//! In-memory store of uploaded CCSDS OEMs, parsed and interpolated by ANISE.
//!
//! Test-app stand-in for the production store (persisted, e.g. S3): OEMs are kept in
//! memory under a caller-chosen key and lost on restart.
//!
//! On upload every OEM is transformed to EME2000 (Earth-centred), the render frame,
//! so states can be drawn as-is whatever frame the file uses. Sampling uses ANISE's
//! interpolation as declared by the OEM (`INTERPOLATION` / `INTERPOLATION_DEGREE`).

use std::collections::BTreeMap;
use std::sync::atomic::{AtomicU64, Ordering};

use anise::constants::frames::EARTH_J2000;
use anise::ephemerides::ephemeris::Ephemeris;
use anise::prelude::*;
use serde_json::{Value, json};

use crate::ephemeris::MAX_SAMPLES;

pub const MAX_OEM_BYTES: usize = 64 * 1024 * 1024;

struct StoredOem {
    ephem: Ephemeris,
    summary: Value,
}

#[derive(Default)]
pub struct OemStore {
    oems: BTreeMap<String, StoredOem>,
}

/// Keys are path segments: keep them URL-safe.
pub fn validate_key(key: &str) -> Result<(), String> {
    let ok = !key.is_empty()
        && key.len() <= 64
        && key
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_' || c == '.');
    if ok {
        Ok(())
    } else {
        Err("key must be 1-64 characters of A-Z, a-z, 0-9, '-', '_' or '.'".into())
    }
}

impl OemStore {
    /// Parse `text` as an OEM and store it under `key` (replacing any existing one).
    pub fn insert(&mut self, key: &str, text: &str, almanac: &Almanac) -> Result<Value, String> {
        validate_key(key)?;
        let parsed = parse_oem_text(text)?;

        let (start, _) = parsed
            .domain()
            .map_err(|e| format!("OEM has no states: {e}"))?;
        let source_frame = parsed
            .orbit_at(start, almanac)
            .map_err(|e| format!("could not read first state: {e}"))?
            .frame;

        // Normalise to the render frame (Earth-centred EME2000).
        let ephem = if source_frame.ephem_origin_match(EARTH_J2000)
            && source_frame.orient_origin_match(EARTH_J2000)
        {
            parsed
        } else {
            parsed
                .transform(EARTH_J2000, almanac)
                .map_err(|e| format!("could not transform {source_frame} to EME2000: {e}"))?
        };

        let (start, end) = ephem.domain().map_err(|e| e.to_string())?;
        let summary = json!({
            "key": key,
            "objectId": ephem.object_id(),
            "objectName": header_value(text, "OBJECT_NAME"),
            "sourceFrame": format!(
                "{} {}",
                header_value(text, "CENTER_NAME").unwrap_or_default(),
                header_value(text, "REF_FRAME").unwrap_or_default()
            ),
            "frame": "EME2000",
            "startMs": start.to_unix_milliseconds(),
            "endMs": end.to_unix_milliseconds(),
            "stateCount": ephem.clone().into_iter().count(),
            "interpolation": format!("{:?}", ephem.interpolation),
            "degree": ephem.degree,
        });
        self.oems.insert(
            key.to_string(),
            StoredOem {
                ephem,
                summary: summary.clone(),
            },
        );
        Ok(summary)
    }

    pub fn list(&self) -> Value {
        Value::Array(self.oems.values().map(|o| o.summary.clone()).collect())
    }

    pub fn summary(&self, key: &str) -> Option<Value> {
        self.oems.get(key).map(|o| o.summary.clone())
    }

    pub fn remove(&mut self, key: &str) -> bool {
        self.oems.remove(key).is_some()
    }

    /// Interpolated states over [start, end] ∩ OEM coverage at `step_s`, always
    /// including the window's end. Times are returned explicitly (UTC Unix ms)
    /// because clamping to the OEM's coverage makes the last step uneven.
    pub fn states(
        &self,
        key: &str,
        start_ms: f64,
        end_ms: f64,
        step_s: f64,
        almanac: &Almanac,
    ) -> Result<Option<Value>, String> {
        let Some(oem) = self.oems.get(key) else {
            return Ok(None);
        };
        if step_s <= 0.0 {
            return Err("`step` must be positive".into());
        }
        let (dom_start, dom_end) = oem.ephem.domain().map_err(|e| e.to_string())?;
        // Clamp in Epoch space: a round trip through f64 milliseconds could land a
        // hair outside the coverage and fail interpolation.
        let from = Epoch::from_unix_milliseconds(start_ms).max(dom_start);
        let to = Epoch::from_unix_milliseconds(end_ms).min(dom_end);

        let mut epochs = Vec::new();
        if from <= to {
            let step = step_s * Unit::Second;
            let mut e = from;
            while e < to {
                epochs.push(e);
                e += step;
                if epochs.len() > MAX_SAMPLES {
                    return Err(format!(
                        "too many samples (> {MAX_SAMPLES}); increase `step`"
                    ));
                }
            }
            epochs.push(to);
        }

        let mut times = Vec::with_capacity(epochs.len());
        let mut pos = Vec::with_capacity(epochs.len() * 3);
        let mut vel = Vec::with_capacity(epochs.len() * 3);
        for e in epochs {
            let orbit = oem
                .ephem
                .orbit_at(e, almanac)
                .map_err(|err| format!("interpolation failed at {e}: {err}"))?;
            times.push(e.to_unix_milliseconds());
            let (r, v) = (orbit.radius_km, orbit.velocity_km_s);
            pos.extend([r.x, r.y, r.z]);
            vel.extend([v.x, v.y, v.z]);
        }

        Ok(Some(json!({
            "key": key,
            "frame": "EME2000",
            "count": times.len(),
            "timesMs": times,
            "positionKm": pos,
            "velocityKmS": vel,
        })))
    }
}

/// ANISE parses OEMs from a path, so round-trip the upload through a temp file.
fn parse_oem_text(text: &str) -> Result<Ephemeris, String> {
    static COUNTER: AtomicU64 = AtomicU64::new(0);
    let path = std::env::temp_dir().join(format!(
        "anise-util-{}-{}.oem",
        std::process::id(),
        COUNTER.fetch_add(1, Ordering::Relaxed)
    ));
    std::fs::write(&path, text).map_err(|e| format!("could not stage OEM: {e}"))?;
    let result = Ephemeris::from_ccsds_oem_file(&path).map_err(|e| format!("invalid OEM: {e}"));
    let _ = std::fs::remove_file(&path);
    result
}

/// First `NAME = value` header line in the OEM text.
fn header_value(text: &str, name: &str) -> Option<String> {
    text.lines().find_map(|line| {
        let (k, v) = line.split_once('=')?;
        (k.trim() == name).then(|| v.trim().to_string())
    })
}
