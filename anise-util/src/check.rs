//! `check` command: validates frame conventions against known geometry.

use anise::math::rotation::DCM;
use anise::prelude::*;

use crate::ephemeris::{EARTH_BODY, MOON_BODY, SolarSystem};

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
pub fn run() -> Result<(), String> {
    let eph = SolarSystem::load()?;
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
