import { Quaternion, Vector3 } from 'three'

/** WGS84 ellipsoid. */
export const WGS84_A_KM = 6378.137
export const WGS84_F = 1 / 298.257223563
const B_KM = WGS84_A_KM * (1 - WGS84_F)
const E2 = WGS84_F * (2 - WGS84_F)
const EP2 = (WGS84_A_KM * WGS84_A_KM - B_KM * B_KM) / (B_KM * B_KM)

/** Earth's rotation rate relative to the stars (IERS), rad/s. */
export const EARTH_ROTATION_RAD_S = 7.292115146706979e-5

const RAD = 180 / Math.PI

/** Geodetic longitude / latitude in degrees (lon in [−180, 180]). */
export interface LonLat {
  lon: number
  lat: number
}

/**
 * Body-fixed (ECEF) km → geodetic lon / lat in degrees (Bowring's single-step
 * formula: sub-millimetre for orbital altitudes, far below a pixel on any map).
 */
export function ecefToLonLat(r: Vector3, out: LonLat): LonLat {
  const p = Math.hypot(r.x, r.y)
  const theta = Math.atan2(r.z * WGS84_A_KM, p * B_KM)
  const s = Math.sin(theta)
  const c = Math.cos(theta)
  out.lat = Math.atan2(r.z + EP2 * B_KM * s * s * s, p - E2 * WGS84_A_KM * c * c * c) * RAD
  out.lon = Math.atan2(r.y, r.x) * RAD
  return out
}

/**
 * Converts EME2000 vectors to Earth-fixed ones at times near a reference epoch.
 *
 * Exact at the reference (the ANISE ITRF93 → EME2000 rotation); elsewhere the Earth
 * is spun about its body Z axis at the sidereal rate. Over a ground-track window of
 * a day this drifts by well under a metre (precession / nutation / polar motion
 * change by milliarcseconds), so one ephemeris sample serves the whole window.
 */
export class EarthFixedFrame {
  private readonly inverse = new Quaternion()
  private readonly spin = new Quaternion()
  private refMs = NaN

  /** `bodyToInertial` is the Earth orientation at `timeMs` (EphemerisState.earthOrientation). */
  setReference(bodyToInertial: Quaternion, timeMs: number): void {
    this.inverse.copy(bodyToInertial).invert()
    this.refMs = timeMs
  }

  get ready(): boolean {
    return Number.isFinite(this.refMs)
  }

  /** EME2000 → Earth-fixed at `timeMs`, written to `out` (may alias `v`). */
  toFixed(v: Vector3, timeMs: number, out: Vector3): Vector3 {
    const angle = -EARTH_ROTATION_RAD_S * ((timeMs - this.refMs) / 1000)
    this.spin.setFromAxisAngle(Z_AXIS, angle)
    return out.copy(v).applyQuaternion(this.inverse).applyQuaternion(this.spin)
  }
}

const Z_AXIS = Object.freeze(new Vector3(0, 0, 1))

/**
 * Lon / lat (degrees) of the point directly under a body, from its Earth-fixed
 * direction: where the surface normal points at it (exact for the Sun; for the
 * Moon the geocentric / geodetic difference is < 0.2°, below label precision).
 */
export function subPoint(dirFixed: Vector3, out: LonLat): LonLat {
  const len = dirFixed.length()
  out.lon = Math.atan2(dirFixed.y, dirFixed.x) * RAD
  out.lat = Math.asin(len > 0 ? Math.min(Math.max(dirFixed.z / len, -1), 1) : 0) * RAD
  return out
}

/**
 * Lunar phase as the fraction of a synodic month since new Moon (0 new, 0.25 first
 * quarter, 0.5 full, 0.75 last quarter), from the Sun→Moon angle around the
 * ecliptic pole. Inputs are Earth-centred EME2000 positions.
 */
export function moonPhase(sun: Vector3, moon: Vector3, eclipticPole: Vector3): number {
  _cross.crossVectors(sun, moon)
  const angle = Math.atan2(_cross.dot(eclipticPole), sun.dot(moon))
  return (angle / (2 * Math.PI) + 1) % 1
}

const _cross = new Vector3()
