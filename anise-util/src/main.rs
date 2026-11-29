//! Mock of the ANISE-backed API the renderer will consume in the real app.
//!
//! Serves sampled Sun/Moon positions and Earth/Moon orientation from real JPL data
//! (DE440s, earth_latest_high_prec.bpc, moon_pa_de440 + moon_fk via `MetaAlmanac::latest()`).
//!
//! Conventions (shared with the three.js renderer — see orbit/src/orbit/ephemeris.ts):
//!   - Render frame: EME2000 (J2000 equatorial), Earth-centred, km. OEM states in
//!     EME2000 can be drawn as-is.
//!   - Times are UTC as Unix milliseconds (hifitime handles UTC→TDB incl. leap seconds).
//!   - `sunPositionKm`: apparent Sun position seen from Earth's centre (LT+S), EME2000 —
//!     the direction sunlight arrives from, used for lighting.
//!   - `moonPositionKm`: geometric Moon position from Earth's centre, EME2000 — the same
//!     (uncorrected) convention as OEM states, so the Moon and spacecraft line up.
//!   - `earthRotation` / `moonRotation`: row-major 3x3 DCMs taking body-fixed vectors
//!     to EME2000 (v_eme = R · v_body). Earth: ITRF93. Moon: MOON_ME (mean Earth /
//!     polar axis — the frame lunar maps use). IAU_* models are fallbacks only.
//!
//! Usage:
//!   cargo run --release -- serve [port]   # default 8787
//!   cargo run --release -- check          # validate frame conventions

use std::collections::HashMap;

use anise::constants::frames::{
    EARTH_ITRF93, EARTH_J2000, IAU_EARTH_FRAME, IAU_MOON_FRAME, MOON_J2000,
    MOON_ME_DE440_ME421_FRAME, SUN_J2000,
};
use anise::math::rotation::DCM;
use anise::prelude::*;
use serde_json::json;
use tiny_http::{Header, Method, Response, Server};

const DEFAULT_PORT: u16 = 8787;
const MAX_SAMPLES: usize = 20_000;

/// A body-fixed frame with a lower-precision fallback for epochs outside the
/// high-precision kernel's coverage.
struct BodyFrame {
    primary: (Frame, &'static str),
    fallback: (Frame, &'static str),
}

const EARTH_BODY: BodyFrame = BodyFrame {
    primary: (EARTH_ITRF93, "ITRF93"),
    fallback: (IAU_EARTH_FRAME, "IAU_EARTH"),
};

/// Moon Mean Earth/polar axis frame realized from the DE440 principal-axes BPC via
/// moon_fk_de440 (the generic MOON_ME id 31001 isn't defined by those kernels).
const MOON_BODY: BodyFrame = BodyFrame {
    primary: (MOON_ME_DE440_ME421_FRAME, "MOON_ME"),
    fallback: (IAU_MOON_FRAME, "IAU_MOON"),
};

struct Ephemeris {
    almanac: Almanac,
}

impl Ephemeris {
    fn load() -> Result<Self, String> {
        eprintln!("Loading ANISE almanac (downloads/caches JPL kernels on first run)...");
        let almanac = MetaAlmanac::latest().map_err(|e| format!("failed to load almanac: {e}"))?;
        Ok(Self { almanac })
    }

    /// Position of `target` relative to Earth's centre in EME2000, km.
    fn position_km(
        &self,
        target: Frame,
        epoch: Epoch,
        ab_corr: Option<Aberration>,
    ) -> Result<[f64; 3], String> {
        let state = self
            .almanac
            .translate(target, EARTH_J2000, epoch, ab_corr)
            .map_err(|e| format!("translation of {target} failed at {epoch}: {e}"))?;
        let r = state.radius_km;
        Ok([r.x, r.y, r.z])
    }

    /// Apparent Sun position relative to Earth's centre in EME2000, km.
    fn sun_position_km(&self, epoch: Epoch) -> Result<[f64; 3], String> {
        self.position_km(SUN_J2000, epoch, Aberration::LT_S)
    }

    /// Geometric Moon position relative to Earth's centre in EME2000, km.
    fn moon_position_km(&self, epoch: Epoch) -> Result<[f64; 3], String> {
        self.position_km(MOON_J2000, epoch, Aberration::NONE)
    }

    /// Body-fixed → EME2000 rotation, and the name of the model that produced it.
    fn body_rotation(&self, body: &BodyFrame, epoch: Epoch) -> Result<(DCM, &'static str), String> {
        if let Ok(dcm) = self.almanac.rotate(body.primary.0, EARTH_J2000, epoch) {
            return Ok((dcm, body.primary.1));
        }
        self.almanac
            .rotate(body.fallback.0, EARTH_J2000, epoch)
            .map(|dcm| (dcm, body.fallback.1))
            .map_err(|e| format!("{} rotation failed at {epoch}: {e}", body.primary.1))
    }

    fn sample(
        &self,
        start_ms: i64,
        step_ms: i64,
        count: usize,
    ) -> Result<serde_json::Value, String> {
        let mut sun = Vec::with_capacity(count * 3);
        let mut moon = Vec::with_capacity(count * 3);
        let mut earth_rot = Vec::with_capacity(count * 9);
        let mut moon_rot = Vec::with_capacity(count * 9);
        let mut earth_models = Vec::with_capacity(count);
        let mut moon_models = Vec::with_capacity(count);

        for i in 0..count {
            let epoch = Epoch::from_unix_milliseconds((start_ms + i as i64 * step_ms) as f64);
            sun.extend(self.sun_position_km(epoch)?);
            moon.extend(self.moon_position_km(epoch)?);

            let (dcm, model) = self.body_rotation(&EARTH_BODY, epoch)?;
            push_row_major(&mut earth_rot, &dcm);
            earth_models.push(model);

            let (dcm, model) = self.body_rotation(&MOON_BODY, epoch)?;
            push_row_major(&mut moon_rot, &dcm);
            moon_models.push(model);
        }

        Ok(json!({
            "frame": "EME2000",
            "earthFrame": summarize_models(&earth_models),
            "moonFrame": summarize_models(&moon_models),
            "startMs": start_ms,
            "stepMs": step_ms,
            "count": count,
            "sunPositionKm": sun,
            "earthRotation": earth_rot,
            "moonPositionKm": moon,
            "moonRotation": moon_rot,
        }))
    }
}

fn push_row_major(out: &mut Vec<f64>, dcm: &DCM) {
    let m = dcm.rot_mat;
    for row in 0..3 {
        for col in 0..3 {
            out.push(m[(row, col)]);
        }
    }
}

/// The single model name if all samples agree, otherwise "mixed".
fn summarize_models(models: &[&'static str]) -> &'static str {
    match models.first() {
        Some(first) if models.iter().all(|m| m == first) => first,
        Some(_) => "mixed",
        None => "",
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

/// v_body = Rᵀ · v_eme for a body-fixed → EME2000 DCM.
fn to_body(dcm: &DCM, v: [f64; 3]) -> [f64; 3] {
    let m = dcm.rot_mat;
    [
        m[(0, 0)] * v[0] + m[(1, 0)] * v[1] + m[(2, 0)] * v[2],
        m[(0, 1)] * v[0] + m[(1, 1)] * v[1] + m[(2, 1)] * v[2],
        m[(0, 2)] * v[0] + m[(1, 2)] * v[1] + m[(2, 2)] * v[2],
    ]
}

/// (latitude°, longitude°, norm) of a vector.
fn lat_lon(v: [f64; 3]) -> (f64, f64, f64) {
    let n = (v[0] * v[0] + v[1] * v[1] + v[2] * v[2]).sqrt();
    (
        (v[2] / n).asin().to_degrees(),
        v[1].atan2(v[0]).to_degrees(),
        n,
    )
}

/// Ecliptic longitude (J2000 mean ecliptic) of an EME2000 vector, degrees.
fn ecliptic_lon(v: [f64; 3]) -> f64 {
    let eps = (84381.406_f64 / 3600.0).to_radians();
    let y = v[1] * eps.cos() + v[2] * eps.sin();
    y.atan2(v[0]).to_degrees()
}

fn wrap180(deg: f64) -> f64 {
    (deg + 540.0).rem_euclid(360.0) - 180.0
}

/// Sanity-checks the frame conventions against known geometry. Each case only
/// comes out right if rotation directions, vector directions and time scales are
/// all correct.
fn check() -> Result<(), String> {
    let eph = Ephemeris::load()?;
    let mut ok = true;
    let mut report = |good: bool, line: String| {
        ok &= good;
        println!("{line} {}", if good { "OK" } else { "MISMATCH" });
    };
    let epoch = |utc: &str| Epoch::from_gregorian_str(utc).map_err(|e| e.to_string());

    // Sub-solar point. lat ≈ solar declination; lon = -(Greenwich apparent solar
    // hour angle) = -((UTC hours + EoT hours) - 12) * 15, EoT = equation of time.
    println!("Sun / Earth orientation:");
    for (utc, exp_lat, exp_lon) in [
        ("2024-03-20T03:06:00 UTC", 0.0, 135.4), // March equinox, EoT ≈ -7.5 min
        ("2024-06-20T12:00:00 UTC", 23.44, 0.4), // June solstice, EoT ≈ -1.5 min
        ("2026-11-29T12:00:00 UTC", -21.5, -2.9), // EoT ≈ +11.6 min
    ] {
        let e = epoch(utc)?;
        let (dcm, model) = eph.body_rotation(&EARTH_BODY, e)?;
        let (lat, lon, dist) = lat_lon(to_body(&dcm, eph.sun_position_km(e)?));
        report(
            (lat - exp_lat).abs() < 0.5 && (lon - exp_lon).abs() < 1.0,
            format!(
                "  {utc} [{model}] sun {:.4} AU, sub-solar lat {lat:7.3}° lon {lon:8.3}° (expected ≈ {exp_lat}°, {exp_lon}°)",
                dist / 149_597_870.7
            ),
        );
    }

    // Lunar phase: Moon − Sun ecliptic longitude is 180° at full moon, 0° at new moon.
    println!("Moon position (phase):");
    for (utc, label, expected) in [
        ("2024-01-25T17:54:00 UTC", "full moon", 180.0),
        (
            "2024-04-08T18:21:00 UTC",
            "new moon (total solar eclipse)",
            0.0,
        ),
    ] {
        let e = epoch(utc)?;
        let moon = eph.moon_position_km(e)?;
        let elong = wrap180(ecliptic_lon(moon) - ecliptic_lon(eph.sun_position_km(e)?));
        let (_, _, dist) = lat_lon(moon);
        let err = wrap180(elong - expected).abs();
        report(
            err < 0.3 && (356_000.0..407_000.0).contains(&dist),
            format!(
                "  {utc} {label}: Moon−Sun ecliptic lon {elong:8.3}° (expected {expected}°), distance {dist:.0} km"
            ),
        );
    }

    // Tidal locking: in MOON_ME, +X is the mean direction to Earth, so Earth must
    // sit within the libration limits (~8° lon, ~7° lat) of +X.
    println!("Moon orientation (near side faces Earth):");
    for utc in ["2024-01-25T17:54:00 UTC", "2026-11-29T12:00:00 UTC"] {
        let e = epoch(utc)?;
        let m = eph.moon_position_km(e)?;
        let (dcm, model) = eph.body_rotation(&MOON_BODY, e)?;
        let (lat, lon, _) = lat_lon(to_body(&dcm, [-m[0], -m[1], -m[2]]));
        report(
            lat.abs() < 8.0 && lon.abs() < 9.0,
            format!(
                "  {utc} [{model}] sub-Earth point lat {lat:6.2}° lon {lon:6.2}° (libration only)"
            ),
        );
    }

    if ok {
        Ok(())
    } else {
        Err("convention check failed".into())
    }
}
