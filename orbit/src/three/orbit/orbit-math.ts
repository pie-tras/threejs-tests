import { Vector3 } from 'three'

/*
 * Two-body (Keplerian) orbit helpers. Deliberately simple: no J2, drag or third
 * bodies. Anything computed here is an *estimate* and is drawn as such (dashed /
 * tinted), distinct from OEM data.
 */

/** Earth GM, km³/s² (WGS-84 / EGM96). */
export const MU_EARTH_KM3_S2 = 398600.4418

/** Bound two-body orbit through a state, in perifocal form. */
interface Ellipse {
  a: number
  e: number
  b: number
  /** Mean motion, rad/s. */
  n: number
  /** Unit vector toward periapsis (r̂ for a ~circular orbit). */
  p: Vector3
  /** In-plane unit vector 90° ahead of `p` (ĥ × p). */
  q: Vector3
}

const _h = new Vector3()
const _e = new Vector3()
const _node = new Vector3()
const _ell: Ellipse = { a: 0, e: 0, b: 0, n: 0, p: new Vector3(), q: new Vector3() }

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

/** Osculating ellipse through (r, v), or null if not a bound, non-degenerate orbit. */
function ellipseFromState(r: Vector3, v: Vector3, mu: number): Ellipse | null {
  const a = semiMajorAxisKm(r, v, mu)
  if (!(a > 0) || !Number.isFinite(a)) return null
  _h.crossVectors(r, v) // angular momentum
  if (_h.lengthSq() === 0) return null // radial trajectory
  // Eccentricity vector: (v × h)/μ − r̂
  _e.crossVectors(v, _h).divideScalar(mu).sub(_ell.p.copy(r).normalize())
  const e = _e.length()
  if (e >= 1) return null

  if (e > 1e-9) _ell.p.copy(_e).divideScalar(e)
  else _ell.p.copy(r).normalize()
  _ell.q.crossVectors(_h.normalize(), _ell.p)
  _ell.a = a
  _ell.e = e
  _ell.b = a * Math.sqrt(1 - e * e)
  _ell.n = Math.sqrt(mu / (a * a * a))
  return _ell
}

/**
 * Points around the osculating two-body orbit through state (r, v), packed xyz in
 * the same frame as r and v. Returns the number of points written, or 0 if the
 * orbit isn't a bound ellipse. Sampled uniformly in eccentric anomaly, which puts
 * more points near perigee where curvature is highest.
 *
 * The loop starts at the ascending node (or, for an equatorial orbit, the +X
 * direction), not at perigee: for a near-circular orbit the perigee direction is
 * ill-defined and swings around as the state changes, which would make anything
 * phased from the first point — e.g. dash patterns — spin. The node only moves as
 * the orbital plane does.
 */
export function osculatingOrbitPoints(
  r: Vector3,
  v: Vector3,
  out: Float32Array,
  mu = MU_EARTH_KM3_S2,
): number {
  const segments = Math.floor(out.length / 3)
  const el = ellipseFromState(r, v, mu)
  if (!el || segments < 3) return 0
  const { a, e, b, p, q } = el
  // _h is ĥ after ellipseFromState. Node line: ẑ × ĥ (fallback: +X in the plane).
  _node.set(-_h.y, _h.x, 0)
  if (_node.lengthSq() < 1e-12) _node.set(1, 0, 0).addScaledVector(_h, -_h.x)
  const nu = Math.atan2(_node.dot(q), _node.dot(p)) // true anomaly of the node
  const E0 = Math.atan2(Math.sqrt(1 - e * e) * Math.sin(nu), e + Math.cos(nu))
  for (let i = 0; i < segments; i++) {
    const E = E0 + (i / segments) * Math.PI * 2
    const x = a * (Math.cos(E) - e)
    const y = b * Math.sin(E)
    out[i * 3] = x * p.x + y * q.x
    out[i * 3 + 1] = x * p.y + y * q.y
    out[i * 3 + 2] = x * p.z + y * q.z
  }
  return segments
}

/**
 * Two-body propagation: the state `dtS` seconds after (r0, v0) (negative = before),
 * by solving Kepler's equation. Returns false if the orbit isn't a bound ellipse.
 * `outR` / `outV` may alias `r0` / `v0`.
 */
export function propagateKepler(
  r0: Vector3,
  v0: Vector3,
  dtS: number,
  outR: Vector3,
  outV?: Vector3,
  mu = MU_EARTH_KM3_S2,
): boolean {
  const el = ellipseFromState(r0, v0, mu)
  if (!el) return false
  const { a, e, b, n, p, q } = el

  // Eccentric and mean anomaly at the initial state.
  const E0 = Math.atan2(r0.dot(q) / b, r0.dot(p) / a + e)
  const M0 = E0 - e * Math.sin(E0)
  // Reduce first so long extrapolations keep full precision in the solver.
  const TWO_PI = Math.PI * 2
  // Wrap to [−π, π): shift by +π, take a non-negative modulo, shift back.
  const M = ((((M0 + n * dtS + Math.PI) % TWO_PI) + TWO_PI) % TWO_PI) - Math.PI

  // Newton on E − e·sin E = M (M in [−π, π)); converges in a few steps for e < 1.
  let E = e < 0.8 ? M : M >= 0 ? Math.PI : -Math.PI
  for (let i = 0; i < 30; i++) {
    const f = E - e * Math.sin(E) - M
    const dE = f / (1 - e * Math.cos(E))
    E -= dE
    if (Math.abs(dE) < 1e-14) break
  }

  const cosE = Math.cos(E)
  const sinE = Math.sin(E)
  const x = a * (cosE - e)
  const y = b * sinE
  if (outV) {
    const Edot = n / (1 - e * cosE)
    const vx = -a * sinE * Edot
    const vy = b * cosE * Edot
    outV.set(vx * p.x + vy * q.x, vx * p.y + vy * q.y, vx * p.z + vy * q.z)
  }
  outR.set(x * p.x + y * q.x, x * p.y + y * q.y, x * p.z + y * q.z)
  return true
}

/** Classical orbital elements of the osculating two-body orbit through a state. */
export interface OrbitalElements {
  /** Semi-major axis, km (negative for hyperbolic orbits). */
  semiMajorAxisKm: number
  eccentricity: number
  /** Inclination, degrees. */
  inclinationDeg: number
  /** Right ascension of the ascending node, degrees [0, 360); NaN if equatorial. */
  raanDeg: number
  /** Argument of periapsis, degrees [0, 360); NaN if circular or equatorial. */
  argPeriapsisDeg: number
  /** True anomaly, degrees [0, 360); NaN if circular. */
  trueAnomalyDeg: number
  /** Periapsis / apoapsis radius, km (apoapsis Infinity when unbound). */
  periapsisRadiusKm: number
  apoapsisRadiusKm: number
  /** Orbital period, s; null if unbound. */
  periodS: number | null
}

/**
 * Osculating classical elements from an inertial state (km, km/s). Angles are
 * referred to the frame of r and v (EME2000 here: RAAN from the J2000 equinox).
 * Returns null for degenerate (radial / zero) states.
 */
export function orbitalElements(
  r: Vector3,
  v: Vector3,
  mu = MU_EARTH_KM3_S2,
): OrbitalElements | null {
  const rMag = r.length()
  if (!(rMag > 0)) return null
  const h = new Vector3().crossVectors(r, v)
  const hMag = h.length()
  if (!(hMag > 0)) return null
  const ecc = new Vector3()
    .crossVectors(v, h)
    .divideScalar(mu)
    .addScaledVector(r, -1 / rMag)
  const e = ecc.length()
  const node = new Vector3(-h.y, h.x, 0) // ẑ × h
  const nMag = node.length()
  const DEG = 180 / Math.PI
  const wrap = (rad: number): number => (((rad * DEG) % 360) + 360) % 360
  const angle = (a: Vector3, b: Vector3, sign: number): number => {
    const c = Math.min(Math.max(a.dot(b) / (a.length() * b.length()), -1), 1)
    const x = Math.acos(c)
    return wrap(sign < 0 ? 2 * Math.PI - x : x)
  }
  const EPS = 1e-9
  const energy = v.lengthSq() / 2 - mu / rMag
  const a = -mu / (2 * energy)
  const p = (hMag * hMag) / mu
  return {
    semiMajorAxisKm: a,
    eccentricity: e,
    inclinationDeg: Math.acos(Math.min(Math.max(h.z / hMag, -1), 1)) * DEG,
    raanDeg: nMag > EPS * hMag ? wrap(Math.atan2(node.y, node.x)) : NaN,
    argPeriapsisDeg: nMag > EPS * hMag && e > EPS ? angle(node, ecc, ecc.z) : NaN,
    trueAnomalyDeg: e > EPS ? angle(ecc, r, r.dot(v)) : NaN,
    periapsisRadiusKm: p / (1 + e),
    apoapsisRadiusKm: e < 1 ? p / (1 - e) : Infinity,
    periodS: e < 1 && a > 0 ? 2 * Math.PI * Math.sqrt((a * a * a) / mu) : null,
  }
}
