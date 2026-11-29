//! Mock of the ANISE-backed API the renderer will consume in the real app.
//!
//! Serves sampled Sun position and Earth orientation from real JPL data
//! (DE440s + earth_latest_high_prec.bpc via `MetaAlmanac::latest()`).
//!
//! Conventions (shared with the three.js renderer — see orbit/src/orbit/ephemeris.ts):
//!   - Render frame: EME2000 (J2000 equatorial), Earth-centred, km. OEM states in
//!     EME2000 can be drawn as-is.
//!   - Times are UTC as Unix milliseconds (hifitime handles UTC→TDB incl. leap seconds).
//!   - `sunPositionKm`: apparent Sun position seen from Earth's centre (LT+S), EME2000.
//!   - `earthRotation`: row-major 3x3 DCM taking Earth body-fixed (ITRF93) vectors to
//!     EME2000: v_eme = R · v_itrf.
//!
//! Usage:
//!   cargo run --release -- serve [port]   # default 8787
//!   cargo run --release -- check          # validate frame conventions

use std::collections::HashMap;

use anise::constants::frames::{EARTH_ITRF93, EARTH_J2000, IAU_EARTH_FRAME, SUN_J2000};
use anise::math::rotation::DCM;
use anise::prelude::*;
use serde_json::json;
use tiny_http::{Header, Method, Response, Server};

const DEFAULT_PORT: u16 = 8787;
const MAX_SAMPLES: usize = 20_000;

/// Which Earth orientation model produced a rotation.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
enum EarthModel {
    /// High-precision ITRF93 from earth_latest_high_prec.bpc (limited coverage).
    Itrf93,
    /// IAU_EARTH from pck11 — lower precision, available at any epoch. Fallback only.
    IauEarth,
}

impl EarthModel {
    fn name(self) -> &'static str {
        match self {
            EarthModel::Itrf93 => "ITRF93",
            EarthModel::IauEarth => "IAU_EARTH",
        }
    }
}

struct Ephemeris {
    almanac: Almanac,
}

impl Ephemeris {
    fn load() -> Result<Self, String> {
        eprintln!("Loading ANISE almanac (downloads/caches JPL kernels on first run)...");
        let almanac = MetaAlmanac::latest().map_err(|e| format!("failed to load almanac: {e}"))?;
        Ok(Self { almanac })
    }

    /// Apparent Sun position relative to Earth's centre in EME2000, km.
    fn sun_position_km(&self, epoch: Epoch) -> Result<[f64; 3], String> {
        let state = self
            .almanac
            .translate(SUN_J2000, EARTH_J2000, epoch, Aberration::LT_S)
            .map_err(|e| format!("sun translation failed at {epoch}: {e}"))?;
        let r = state.radius_km;
        Ok([r.x, r.y, r.z])
    }

    /// Earth body-fixed → EME2000 rotation. Prefers ITRF93, falls back to IAU_EARTH
    /// outside the high-precision kernel's coverage.
    fn earth_rotation(&self, epoch: Epoch) -> Result<(DCM, EarthModel), String> {
        if let Ok(dcm) = self.almanac.rotate(EARTH_ITRF93, EARTH_J2000, epoch) {
            return Ok((dcm, EarthModel::Itrf93));
        }
        self.almanac
            .rotate(IAU_EARTH_FRAME, EARTH_J2000, epoch)
            .map(|dcm| (dcm, EarthModel::IauEarth))
            .map_err(|e| format!("earth rotation failed at {epoch}: {e}"))
    }

    fn sample(
        &self,
        start_ms: i64,
        step_ms: i64,
        count: usize,
    ) -> Result<serde_json::Value, String> {
        let mut sun = Vec::with_capacity(count * 3);
        let mut rot = Vec::with_capacity(count * 9);
        let mut models = Vec::with_capacity(count);

        for i in 0..count {
            let epoch = Epoch::from_unix_milliseconds((start_ms + i as i64 * step_ms) as f64);
            sun.extend(self.sun_position_km(epoch)?);
            let (dcm, model) = self.earth_rotation(epoch)?;
            let m = dcm.rot_mat;
            for row in 0..3 {
                for col in 0..3 {
                    rot.push(m[(row, col)]);
                }
            }
            models.push(model);
        }

        let earth_frame = if models.iter().all(|m| *m == EarthModel::Itrf93) {
            "ITRF93"
        } else if models.iter().all(|m| *m == EarthModel::IauEarth) {
            "IAU_EARTH"
        } else {
            "mixed"
        };

        Ok(json!({
            "frame": "EME2000",
            "earthFrame": earth_frame,
            "startMs": start_ms,
            "stepMs": step_ms,
            "count": count,
            "sunPositionKm": sun,
            "earthRotation": rot,
        }))
    }
}

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let result = match args.first().map(String::as_str) {
        Some("check") => check(),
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

fn serve(port: u16) -> Result<(), String> {
    let eph = Ephemeris::load()?;
    let server = Server::http(("127.0.0.1", port)).map_err(|e| e.to_string())?;
    eprintln!(
        "Ephemeris API on http://127.0.0.1:{port}/ephemeris?start=<unixMs>&end=<unixMs>&step=<s>"
    );

    for request in server.incoming_requests() {
        let (status, body) = if *request.method() != Method::Get {
            (405, json!({ "error": "method not allowed" }))
        } else {
            route(&eph, request.url())
        };
        let response = Response::from_string(body.to_string())
            .with_status_code(status)
            .with_header(header("Content-Type", "application/json"))
            .with_header(header("Access-Control-Allow-Origin", "*"));
        if let Err(e) = request.respond(response) {
            eprintln!("failed to respond: {e}");
        }
    }
    Ok(())
}

fn route(eph: &Ephemeris, url: &str) -> (u16, serde_json::Value) {
    let (path, query) = url.split_once('?').unwrap_or((url, ""));
    match path {
        "/health" => (200, json!({ "ok": true })),
        "/ephemeris" => match ephemeris_request(eph, &parse_query(query)) {
            Ok(v) => (200, v),
            Err(e) => (400, json!({ "error": e })),
        },
        _ => (404, json!({ "error": "not found" })),
    }
}

/// GET /ephemeris?start=<unixMs>&end=<unixMs>&step=<seconds>
/// Samples [start, end] inclusive at `step` (default 60 s).
fn ephemeris_request(
    eph: &Ephemeris,
    q: &HashMap<String, String>,
) -> Result<serde_json::Value, String> {
    let num = |k: &str| -> Result<f64, String> {
        q.get(k)
            .ok_or_else(|| format!("missing `{k}`"))?
            .parse::<f64>()
            .map_err(|_| format!("`{k}` must be a number"))
    };
    let start_ms = num("start")? as i64;
    let end_ms = num("end")? as i64;
    let step_ms = (q
        .get("step")
        .map(|_| num("step"))
        .transpose()?
        .unwrap_or(60.0)
        * 1000.0) as i64;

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
    eph.sample(start_ms, step_ms, count)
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

// --- Convention check -----------------------------------------------------------

/// Sanity-checks the frame conventions against known solar geometry: the Sun's
/// distance, and the sub-solar point (where the Sun is overhead) on Earth, which
/// only comes out right if the rotation direction and time scales are all correct.
fn check() -> Result<(), String> {
    let eph = Ephemeris::load()?;
    // (UTC, expected sub-solar lat, lon in degrees, approx.)
    // lat ≈ solar declination; lon = -(Greenwich apparent solar hour angle)
    //     = -((UTC hours + EoT hours) - 12) * 15, EoT = equation of time.
    let cases = [
        ("2024-03-20T03:06:00 UTC", 0.0, 135.4), // March equinox, EoT ≈ -7.5 min
        ("2024-06-20T12:00:00 UTC", 23.44, 0.4), // June solstice, EoT ≈ -1.5 min
        ("2026-11-29T12:00:00 UTC", -21.5, -2.9), // EoT ≈ +11.6 min, Sun already past Greenwich
    ];
    let mut ok = true;
    for (utc, exp_lat, exp_lon) in cases {
        let epoch = Epoch::from_gregorian_str(utc).map_err(|e| e.to_string())?;
        let sun = eph.sun_position_km(epoch)?;
        let (dcm, model) = eph.earth_rotation(epoch)?;
        // v_itrf = Rᵀ · v_eme
        let m = dcm.rot_mat;
        let b = [
            m[(0, 0)] * sun[0] + m[(1, 0)] * sun[1] + m[(2, 0)] * sun[2],
            m[(0, 1)] * sun[0] + m[(1, 1)] * sun[1] + m[(2, 1)] * sun[2],
            m[(0, 2)] * sun[0] + m[(1, 2)] * sun[1] + m[(2, 2)] * sun[2],
        ];
        let dist = (b[0] * b[0] + b[1] * b[1] + b[2] * b[2]).sqrt();
        let lat = (b[2] / dist).asin().to_degrees();
        let lon = b[1].atan2(b[0]).to_degrees();
        let good = (lat - exp_lat).abs() < 0.5 && (lon - exp_lon).abs() < 1.0;
        ok &= good;
        println!(
            "{utc} [{}] sun {:.4} AU, sub-solar lat {lat:7.3}° lon {lon:8.3}° (expected ≈ {exp_lat}°, {exp_lon}°) {}",
            model.name(),
            dist / 149_597_870.7,
            if good { "OK" } else { "MISMATCH" }
        );
    }
    if ok {
        Ok(())
    } else {
        Err("convention check failed".into())
    }
}
