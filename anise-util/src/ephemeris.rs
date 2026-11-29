//! Sun / Earth / Moon ephemeris sampling (see main.rs for conventions).

use anise::constants::frames::{
    EARTH_ITRF93, EARTH_J2000, IAU_EARTH_FRAME, IAU_MOON_FRAME, MOON_J2000,
    MOON_ME_DE440_ME421_FRAME, SUN_J2000,
};
use anise::math::rotation::DCM;
use anise::prelude::*;
use serde_json::json;

/// Upper bound on samples per request.
pub const MAX_SAMPLES: usize = 20_000;

/// A body-fixed frame with a lower-precision fallback for epochs outside the
/// high-precision kernel's coverage.
pub struct BodyFrame {
    primary: (Frame, &'static str),
    fallback: (Frame, &'static str),
}

pub const EARTH_BODY: BodyFrame = BodyFrame {
    primary: (EARTH_ITRF93, "ITRF93"),
    fallback: (IAU_EARTH_FRAME, "IAU_EARTH"),
};

/// Moon Mean Earth/polar axis frame realized from the DE440 principal-axes BPC via
/// moon_fk_de440 (the generic MOON_ME id 31001 isn't defined by those kernels).
pub const MOON_BODY: BodyFrame = BodyFrame {
    primary: (MOON_ME_DE440_ME421_FRAME, "MOON_ME"),
    fallback: (IAU_MOON_FRAME, "IAU_MOON"),
};

/// Sun/Moon positions and Earth/Moon orientation from the loaded JPL kernels.
pub struct SolarSystem {
    pub almanac: Almanac,
}

impl SolarSystem {
    pub fn load() -> Result<Self, String> {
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
    pub fn sun_position_km(&self, epoch: Epoch) -> Result<[f64; 3], String> {
        self.position_km(SUN_J2000, epoch, Aberration::LT_S)
    }

    /// Geometric Moon position relative to Earth's centre in EME2000, km.
    pub fn moon_position_km(&self, epoch: Epoch) -> Result<[f64; 3], String> {
        self.position_km(MOON_J2000, epoch, Aberration::NONE)
    }

    /// Body-fixed → EME2000 rotation, and the name of the model that produced it.
    pub fn body_rotation(
        &self,
        body: &BodyFrame,
        epoch: Epoch,
    ) -> Result<(DCM, &'static str), String> {
        if let Ok(dcm) = self.almanac.rotate(body.primary.0, EARTH_J2000, epoch) {
            return Ok((dcm, body.primary.1));
        }
        self.almanac
            .rotate(body.fallback.0, EARTH_J2000, epoch)
            .map(|dcm| (dcm, body.fallback.1))
            .map_err(|e| format!("{} rotation failed at {epoch}: {e}", body.primary.1))
    }

    pub fn sample(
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
