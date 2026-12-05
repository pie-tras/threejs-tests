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
//!
//! Usage:
//!   cargo run --release -- serve [port]   # default 8787
//!   cargo run --release -- check          # validate frame conventions

mod check;
mod ephemeris;
mod oem;

use std::collections::HashMap;
use std::io::Read;

use serde_json::{Value, json};
use tiny_http::{Header, Method, Request, Response, Server};

use ephemeris::{MAX_SAMPLES, SolarSystem};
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
}

type Reply = (u16, Value);

fn serve(port: u16) -> Result<(), String> {
    let mut app = App {
        sys: SolarSystem::load()?,
        oems: OemStore::default(),
    };
    let server = Server::http(("127.0.0.1", port)).map_err(|e| e.to_string())?;
    eprintln!("Ephemeris API on http://127.0.0.1:{port} (see main.rs for endpoints)");

    for mut request in server.incoming_requests() {
        let (status, body) = handle(&mut app, &mut request);
        let response = Response::from_string(body.to_string())
            .with_status_code(status)
            .with_header(header("Content-Type", "application/json"))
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
            None => not_found(key),
        },
        (Method::Delete, ["oem", key]) => {
            if app.oems.remove(key) {
                (200, json!({ "deleted": key }))
            } else {
                not_found(key)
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
                Ok(None) => not_found(key),
                Err(e) => (400, json!({ "error": e })),
            }
        }
        (_, ["health" | "ephemeris" | "oem", ..]) => {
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

fn not_found(key: &str) -> Reply {
    (404, json!({ "error": format!("no OEM with key `{key}`") }))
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
