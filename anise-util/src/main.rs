//! Mock of the ANISE-backed API the renderer will consume in the real app.
//!
//! Serves sampled Sun/Moon positions and Earth/Moon orientation from real JPL data
//! (DE440s, earth_latest_high_prec.bpc, moon_pa_de440 + moon_fk via `MetaAlmanac::latest()`),
//! and spacecraft states from uploaded CCSDS OEMs.
//!
//! Conventions (shared with the three.js renderer — see orbit/src/orbit/ephemeris.ts):
//!   - Render frame: EME2000 (J2000 equatorial), Earth-centred, km. Uploaded OEMs are
//!     transformed to it, so all positions are directly drawable.
//!   - Times are UTC as Unix milliseconds (hifitime handles UTC→TDB incl. leap seconds).
//!   - `sunPositionKm`: apparent Sun position seen from Earth's centre (LT+S), EME2000 —
//!     the direction sunlight arrives from, used for lighting.
//!   - `moonPositionKm`: geometric Moon position from Earth's centre, EME2000 — the same
//!     (uncorrected) convention as OEM states, so the Moon and spacecraft line up.
//!   - `earthRotation` / `moonRotation`: row-major 3x3 DCMs taking body-fixed vectors
//!     to EME2000 (v_eme = R · v_body). Earth: ITRF93. Moon: MOON_ME (mean Earth /
//!     polar axis — the frame lunar maps use). IAU_* models are fallbacks only.
//!
//! Endpoints:
//!   GET    /health
//!   GET    /ephemeris?start=<unixMs>&end=<unixMs>&step=<s>
//!   GET    /oem                                   list uploaded OEMs
//!   POST   /oem/<key>          (body: OEM text)   parse + store (replaces existing)
//!   GET    /oem/<key>                             summary
//!   DELETE /oem/<key>
//!   GET    /oem/<key>/states?start&end&step       interpolated states (default step 30 s)
//!   GET    /image                                 list uploaded images
//!   POST   /image/<key>?name=  (body: image file) decode + compute stats (PNG/JPEG/TIFF,
//!                                                 8/16-bit and float)
//!   GET    /image/<key>                           summary (size, channels, sample type, timings)
//!   GET    /image/<key>/stats                     statistics (frontend `ImageStats` shape)
//!   GET    /image/<key>/data                      raw samples, little-endian, interleaved,
//!                                                 row 0 = top (gzip if accepted)
//!   DELETE /image/<key>
//!
//! Usage:
//!   cargo run --release -- serve [port]   # default 8787
//!   cargo run --release -- check          # validate frame conventions

mod check;
mod ephemeris;
mod image_store;
mod oem;

use std::collections::HashMap;
use std::io::{Read, Write};

use serde_json::{Value, json};
use tiny_http::{Header, Method, Request, Response, Server};

use ephemeris::{MAX_SAMPLES, SolarSystem};
use image_store::{ImageStore, MAX_IMAGE_BYTES};
use oem::{MAX_OEM_BYTES, OemStore};

const DEFAULT_PORT: u16 = 8787;

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let result = match args.first().map(String::as_str) {
        Some("check") => check::run(),
        Some("serve") | None => {
            let port = args
                .get(1)
                .and_then(|p| p.parse().ok())
                .unwrap_or(DEFAULT_PORT);
            serve(port)
        }
        Some(other) => Err(format!(
            "unknown command `{other}` (expected `serve [port]` or `check`)"
        )),
    };
    if let Err(e) = result {
        eprintln!("error: {e}");
        std::process::exit(1);
    }
}

// --- HTTP ---------------------------------------------------------------------

struct App {
    sys: SolarSystem,
    oems: OemStore,
    images: ImageStore,
}

type Reply = (u16, Value);

fn serve(port: u16) -> Result<(), String> {
    let mut app = App {
        sys: SolarSystem::load()?,
        oems: OemStore::default(),
        images: ImageStore::default(),
    };
    let server = Server::http(("127.0.0.1", port)).map_err(|e| e.to_string())?;
    eprintln!("Ephemeris API on http://127.0.0.1:{port} (see main.rs for endpoints)");

    for mut request in server.incoming_requests() {
        // Binary routes first; everything else is JSON.
        let response = match binary_response(&app, &request) {
            Some(r) => r,
            None => {
                let (status, body) = handle(&mut app, &mut request);
                Response::from_data(body.to_string().into_bytes())
                    .with_status_code(status)
                    .with_header(header("Content-Type", "application/json"))
            }
        };
        let response = response
            .with_header(header("Access-Control-Allow-Origin", "*"))
            .with_header(header(
                "Access-Control-Allow-Methods",
                "GET, POST, DELETE, OPTIONS",
            ))
            .with_header(header("Access-Control-Allow-Headers", "Content-Type"));
        if let Err(e) = request.respond(response) {
            eprintln!("failed to respond: {e}");
        }
    }
    Ok(())
}

fn handle(app: &mut App, request: &mut Request) -> Reply {
    let url = request.url().to_string();
    let (path, query) = url.split_once('?').unwrap_or((&url, ""));
    let q = parse_query(query);
    let segments: Vec<&str> = path.trim_matches('/').split('/').collect();
    let method = request.method().clone();

    match (&method, segments.as_slice()) {
        (Method::Options, _) => (204, Value::Null),
        (Method::Get, ["health"]) => (200, json!({ "ok": true })),
        (Method::Get, ["ephemeris"]) => reply(ephemeris_request(&app.sys, &q)),
        (Method::Get, ["oem"]) => (200, app.oems.list()),
        (Method::Post, ["oem", key]) => match read_body(request) {
            Ok(text) => match app.oems.insert(key, &text, &app.sys.almanac) {
                Ok(summary) => (201, summary),
                Err(e) => (400, json!({ "error": e })),
            },
            Err(e) => (400, json!({ "error": e })),
        },
        (Method::Get, ["oem", key]) => match app.oems.summary(key) {
            Some(s) => (200, s),
            None => not_found("OEM", key),
        },
        (Method::Delete, ["oem", key]) => {
            if app.oems.remove(key) {
                (200, json!({ "deleted": key }))
            } else {
                not_found("OEM", key)
            }
        }
        (Method::Get, ["oem", key, "states"]) => {
            let result = (|| {
                let start = num(&q, "start", None)?;
                let end = num(&q, "end", None)?;
                let step = num(&q, "step", Some(30.0))?;
                app.oems.states(key, start, end, step, &app.sys.almanac)
            })();
            match result {
                Ok(Some(v)) => (200, v),
                Ok(None) => not_found("OEM", key),
                Err(e) => (400, json!({ "error": e })),
            }
        }
        (Method::Get, ["image"]) => (200, app.images.list()),
        (Method::Post, ["image", key]) => match read_bytes(request, MAX_IMAGE_BYTES) {
            Ok(bytes) => {
                let name = q.get("name").map(|n| percent_decode(n));
                match app.images.insert(key, name.as_deref(), &bytes) {
                    Ok(summary) => (201, summary),
                    Err(e) => (400, json!({ "error": e })),
                }
            }
            Err(e) => (400, json!({ "error": e })),
        },
        (Method::Get, ["image", key]) => match app.images.summary(key) {
            Some(s) => (200, s),
            None => not_found("image", key),
        },
        (Method::Get, ["image", key, "stats"]) => match app.images.stats(key) {
            Some(s) => (200, s),
            None => not_found("image", key),
        },
        (Method::Get, ["image", key, "data"]) => not_found("image", key), // binary_response handles hits
        (Method::Delete, ["image", key]) => {
            if app.images.remove(key) {
                (200, json!({ "deleted": key }))
            } else {
                not_found("image", key)
            }
        }
        (_, ["health" | "ephemeris" | "oem" | "image", ..]) => {
            (405, json!({ "error": "method not allowed" }))
        }
        _ => (404, json!({ "error": "not found" })),
    }
}

fn reply(result: Result<Value, String>) -> Reply {
    match result {
        Ok(v) => (200, v),
        Err(e) => (400, json!({ "error": e })),
    }
}

fn not_found(kind: &str, key: &str) -> Reply {
    (
        404,
        json!({ "error": format!("no {kind} with key `{key}`") }),
    )
}

/// GET /image/<key>/data: raw samples, gzip-compressed when the client accepts it
/// (samples compress well and this is the bulk of the transfer).
fn binary_response(app: &App, request: &Request) -> Option<Response<std::io::Cursor<Vec<u8>>>> {
    if *request.method() != Method::Get {
        return None;
    }
    let url = request.url();
    let path = url.split_once('?').map_or(url, |(p, _)| p);
    let segments: Vec<&str> = path.trim_matches('/').split('/').collect();
    let ["image", key, "data"] = segments.as_slice() else {
        return None;
    };
    let samples = app.images.samples(key)?;
    let raw = samples.to_le_bytes();
    let gzip = request
        .headers()
        .iter()
        .any(|h| h.field.equiv("Accept-Encoding") && h.value.as_str().contains("gzip"));
    let response = if gzip {
        let mut enc = flate2::write::GzEncoder::new(
            Vec::with_capacity(raw.len() / 2),
            flate2::Compression::fast(),
        );
        enc.write_all(&raw).ok()?;
        Response::from_data(enc.finish().ok()?).with_header(header("Content-Encoding", "gzip"))
    } else {
        Response::from_data(raw)
    };
    Some(response.with_header(header("Content-Type", "application/octet-stream")))
}

fn read_bytes(request: &mut Request, limit: usize) -> Result<Vec<u8>, String> {
    if request.body_length().is_some_and(|n| n > limit) {
        return Err(format!("body larger than {limit} bytes"));
    }
    let mut bytes = Vec::new();
    request
        .as_reader()
        .take(limit as u64 + 1)
        .read_to_end(&mut bytes)
        .map_err(|e| format!("could not read body: {e}"))?;
    if bytes.len() > limit {
        return Err(format!("body larger than {limit} bytes"));
    }
    Ok(bytes)
}

/// Minimal %XX / '+' decoding for query values (invalid escapes are kept as-is).
fn percent_decode(s: &str) -> String {
    let b = s.as_bytes();
    let mut out = Vec::with_capacity(b.len());
    let mut i = 0;
    while i < b.len() {
        let hex = (b[i] == b'%' && i + 2 < b.len())
            .then(|| std::str::from_utf8(&b[i + 1..i + 3]).ok())
            .flatten()
            .and_then(|h| u8::from_str_radix(h, 16).ok());
        match (hex, b[i]) {
            (Some(v), _) => {
                out.push(v);
                i += 3;
                continue;
            }
            (None, b'+') => out.push(b' '),
            (None, c) => out.push(c),
        }
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn read_body(request: &mut Request) -> Result<String, String> {
    if request.body_length().is_some_and(|n| n > MAX_OEM_BYTES) {
        return Err(format!("OEM larger than {MAX_OEM_BYTES} bytes"));
    }
    let mut text = String::new();
    request
        .as_reader()
        .take(MAX_OEM_BYTES as u64 + 1)
        .read_to_string(&mut text)
        .map_err(|e| format!("could not read body as UTF-8 text: {e}"))?;
    if text.len() > MAX_OEM_BYTES {
        return Err(format!("OEM larger than {MAX_OEM_BYTES} bytes"));
    }
    Ok(text)
}

/// Numeric query parameter, with an optional default.
fn num(q: &HashMap<String, String>, key: &str, default: Option<f64>) -> Result<f64, String> {
    match (q.get(key), default) {
        (Some(v), _) => v
            .parse::<f64>()
            .map_err(|_| format!("`{key}` must be a number")),
        (None, Some(d)) => Ok(d),
        (None, None) => Err(format!("missing `{key}`")),
    }
}

/// GET /ephemeris?start=<unixMs>&end=<unixMs>&step=<seconds>
/// Samples [start, end] inclusive at `step` (default 60 s).
fn ephemeris_request(sys: &SolarSystem, q: &HashMap<String, String>) -> Result<Value, String> {
    let start_ms = num(q, "start", None)? as i64;
    let end_ms = num(q, "end", None)? as i64;
    let step_ms = (num(q, "step", Some(60.0))? * 1000.0) as i64;

    if step_ms <= 0 {
        return Err("`step` must be positive".into());
    }
    if end_ms < start_ms {
        return Err("`end` must be >= `start`".into());
    }
    let count = ((end_ms - start_ms) / step_ms) as usize + 1;
    if count > MAX_SAMPLES {
        return Err(format!(
            "too many samples ({count} > {MAX_SAMPLES}); increase `step`"
        ));
    }
    sys.sample(start_ms, step_ms, count)
}

fn parse_query(query: &str) -> HashMap<String, String> {
    query
        .split('&')
        .filter_map(|kv| kv.split_once('='))
        .map(|(k, v)| (k.to_string(), v.to_string()))
        .collect()
}

fn header(name: &str, value: &str) -> Header {
    Header::from_bytes(name.as_bytes(), value.as_bytes()).expect("static header is valid")
}
