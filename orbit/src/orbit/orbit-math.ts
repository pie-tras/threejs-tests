import { Vector3 } from 'three'

/** Earth GM, km³/s² (WGS-84 / EGM96). */
export const MU_EARTH_KM3_S2 = 398600.4418

const _h = new Vector3()
const _e = new Vector3()
const _p = new Vector3()
const _q = new Vector3()

/** Semi-major axis from a state (vis-viva); ≤ 0 or non-finite when unbound. */
export function semiMajorAxisKm(r: Vector3, v: Vector3, mu = MU_EARTH_KM3_S2): number {
  return 1 / (2 / r.length() - v.lengthSq() / mu)
}

/** Two-body orbital period from a state, ms; null if the orbit isn't bound. */
export function periodMs(r: Vector3, v: Vector3, mu = MU_EARTH_KM3_S2): number | null {
  const a = semiMajorAxisKm(r, v, mu)
  if (!(a > 0) || !Number.isFinite(a)) return null
  return 2 * Math.PI * Math.sqrt((a * a * a) / mu) * 1000
}

/**
 * Points around the osculating two-body orbit through state (r, v), packed xyz in
 * the same frame as r and v. This is the Keplerian ellipse the craft would follow
 * from this instant with no perturbations (J2, drag, third bodies). Returns the
 * number of points written, or 0 if the orbit isn't a bound ellipse.
 *
 * Sampled uniformly in eccentric anomaly, which concentrates points near perigee
 * where curvature is highest.
 */
export function osculatingOrbitPoints(
  r: Vector3,
  v: Vector3,
  out: Float32Array,
  mu = MU_EARTH_KM3_S2,
): number {
  const segments = Math.floor(out.length / 3)
  const a = semiMajorAxisKm(r, v, mu)
  if (!(a > 0) || !Number.isFinite(a) || segments < 3) return 0

  _h.crossVectors(r, v) // angular momentum
  if (_h.lengthSq() === 0) return 0 // radial trajectory
  // Eccentricity vector: (v × h)/μ − r̂
  _e.crossVectors(v, _h).divideScalar(mu).sub(_p.copy(r).normalize())
  const e = _e.length()
  if (e >= 1) return 0

  // Perifocal basis: P toward periapsis (or r̂ for a ~circular orbit), Q = ĥ × P.
  if (e > 1e-9) _p.copy(_e).divideScalar(e)
  else _p.copy(r).normalize()
  _q.crossVectors(_h.normalize(), _p)

  const b = a * Math.sqrt(1 - e * e)
  for (let i = 0; i < segments; i++) {
    const E = (i / segments) * Math.PI * 2
    const x = a * (Math.cos(E) - e)
    const y = b * Math.sin(E)
    out[i * 3] = x * _p.x + y * _q.x
    out[i * 3 + 1] = x * _p.y + y * _q.y
    out[i * 3 + 2] = x * _p.z + y * _q.z
  }
  return segments
}
