import {
  BufferGeometry,
  Float32BufferAttribute,
  Group,
  Line,
  LineBasicMaterial,
  LineDashedMaterial,
  LineLoop,
  Vector3,
} from 'three'
import type { Trajectories } from './ephemeris'
import { disposeObject } from '../core/util'
import { EARTH_RADIUS_KM, OBLIQUITY_J2000_RAD } from './frames'

export const DEBUG_COLORS = {
  /** Earth's spin axis + equator, from the live ephemeris orientation. */
  earth: 0x00e5ff,
  /** EME2000 Z axis (J2000 mean pole), fixed. */
  j2000: 0x9e9e9e,
  /** Ecliptic pole + ecliptic plane (the Sun's apparent yearly path). */
  ecliptic: 0xffd54f,
  /** Earth → Sun direction. */
  sun: 0xff9800,
  /** The Moon's actual path over ± half a sidereal month. */
  moonOrbit: 0xce93d8,
  /** Earth's heliocentric orbit near "now", drawn in the Earth-centred frame. */
  earthOrbit: 0x66bb6a,
} as const

/** Earth orbit arc half-span: ±6 h ≈ ±640,000 km, well past the Moon's orbit. */
export const EARTH_ARC_HALF_SPAN_MS = 6 * 3_600_000

/**
 * Geometry overlay for checking frames by eye.
 *
 * In EME2000 the J2000 pole is Z, so Earth's spin axis sits ~on Z (it drifts only by
 * precession/nutation, ~0.4° by the 2020s). Earth's 23.44° tilt shows up as the
 * ecliptic being inclined to the equator: the angle between the cyan equator ring
 * and the yellow ecliptic ring. The orange Sun line should always lie in the
 * ecliptic ring.
 *
 * Paths (fed by `setTrajectories`, both from the ephemeris, not idealised shapes):
 *   - Moon orbit: the Moon's sampled geocentric path — a perturbed ellipse inclined
 *     ~5° to the ecliptic.
 *   - Earth orbit arc: where Earth was / will be relative to the Sun, placed so it
 *     passes through Earth now: p(t') = S(t) − S(t'), with S the Earth→Sun vector.
 *     It lies in the ecliptic and runs along Earth's direction of travel.
 *
 * `body` must be parented to Earth's body-fixed object; `world` lives in EME2000.
 */
export class DebugOverlay {
  readonly world = new Group()
  readonly body = new Group()

  private readonly sunLine: Line
  private readonly moonOrbit: Line
  private readonly earthArc: Line
  private trajectories: Trajectories | null = null

  constructor(radiusKm = EARTH_RADIUS_KM) {
    this.world.name = 'debug-world'
    this.body.name = 'debug-body'

    const axisLen = radiusKm * 1.8
    const ringR = radiusKm * 1.6

    // Body-fixed: spin axis (pole to pole) and equator.
    this.body.add(
      line([0, 0, -axisLen], [0, 0, axisLen], DEBUG_COLORS.earth),
      ring(ringR, DEBUG_COLORS.earth),
    )

    // Inertial: J2000 pole (dashed so it's distinguishable when nearly coincident
    // with the spin axis), ecliptic pole and ecliptic plane.
    const j2000 = line([0, 0, -axisLen * 1.15], [0, 0, axisLen * 1.15], DEBUG_COLORS.j2000, true)

    const ecliptic = new Group()
    ecliptic.name = 'ecliptic'
    // Rotating Z by +ε about X gives the ecliptic pole (0, -sin ε, cos ε) — RA 18h,
    // Dec 66.56° — and tilts the XY ring onto the ecliptic plane.
    ecliptic.rotation.x = OBLIQUITY_J2000_RAD
    ecliptic.add(
      line([0, 0, -axisLen], [0, 0, axisLen], DEBUG_COLORS.ecliptic),
      ring(ringR * 1.05, DEBUG_COLORS.ecliptic),
    )

    this.sunLine = line([0, 0, 0], [1, 0, 0], DEBUG_COLORS.sun)
    this.sunLine.scale.setScalar(ringR * 1.3)
    this.sunLine.visible = false

    this.moonOrbit = dynamicLine(DEBUG_COLORS.moonOrbit)
    this.earthArc = dynamicLine(DEBUG_COLORS.earthOrbit)

    this.world.add(j2000, ecliptic, this.sunLine, this.moonOrbit, this.earthArc)
    this.setVisible(false)
  }

  /** Long-span samples for the Moon orbit and Earth orbit arc. */
  setTrajectories(t: Trajectories): void {
    this.trajectories = t
    setPositions(this.moonOrbit, t.moonPositionKm)
  }

  /** Time span the current trajectories cover, or null. */
  get trajectorySpan(): { startMs: number; endMs: number } | null {
    const t = this.trajectories
    return t ? { startMs: t.startMs, endMs: t.startMs + (t.count - 1) * t.stepMs } : null
  }

  /**
   * Rebuild the Earth orbit arc around `timeMs`. `sunNowKm` is the interpolated
   * Earth→Sun vector at `timeMs`, so the arc passes exactly through Earth.
   */
  updateEarthArc(timeMs: number, sunNowKm: Vector3): void {
    const t = this.trajectories
    if (!t) return
    const tEnd = t.startMs + (t.count - 1) * t.stepMs
    const from = Math.max(timeMs - EARTH_ARC_HALF_SPAN_MS, t.startMs)
    const to = Math.min(timeMs + EARTH_ARC_HALF_SPAN_MS, tEnd)
    if (from > timeMs || to < timeMs) return

    // Exact endpoints and "now" (the origin), with the hourly samples in between.
    const times = [from]
    const k0 = Math.floor((from - t.startMs) / t.stepMs) + 1
    for (let k = k0; t.startMs + k * t.stepMs < to; k++) times.push(t.startMs + k * t.stepMs)
    times.push(to, timeMs)
    times.sort((a, b) => a - b)

    const pts: number[] = []
    for (const tk of times) {
      if (tk === timeMs) {
        pts.push(0, 0, 0) // p(now) = S(now) − S(now)
        continue
      }
      lerpSample(t.sunPositionKm, t, tk, _s)
      pts.push(sunNowKm.x - _s.x, sunNowKm.y - _s.y, sunNowKm.z - _s.z)
    }
    setPositions(this.earthArc, pts)
  }

  /** Point the Sun line along the Earth → Sun direction (EME2000). */
  setSunPosition(sunPositionKm: Vector3): void {
    const dir = _dir.copy(sunPositionKm).normalize()
    this.sunLine.quaternion.setFromUnitVectors(_xAxis, dir)
    this.sunLine.visible = true
  }

  setVisible(visible: boolean): void {
    this.world.visible = visible
    this.body.visible = visible
  }

  dispose(): void {
    for (const root of [this.world, this.body]) {
      root.removeFromParent()
      disposeObject(root)
    }
  }
}

const _dir = new Vector3()
const _s = new Vector3()
const _xAxis = new Vector3(1, 0, 0)

function line(a: number[], b: number[], color: number, dashed = false): Line {
  const geometry = new BufferGeometry()
  geometry.setAttribute('position', new Float32BufferAttribute([...a, ...b], 3))
  const material = dashed
    ? new LineDashedMaterial({ color, dashSize: 600, gapSize: 400 })
    : new LineBasicMaterial({ color })
  const l = new Line(geometry, material)
  if (dashed) l.computeLineDistances()
  return l
}

/** Linearly interpolate a packed xyz trajectory at `timeMs` (clamped to the span). */
function lerpSample(xyz: Float64Array, t: Trajectories, timeMs: number, out: Vector3): Vector3 {
  const x = Math.min(Math.max((timeMs - t.startMs) / t.stepMs, 0), t.count - 1)
  const i = Math.min(Math.floor(x), t.count - 2)
  const f = x - i
  const a = i * 3
  const b = a + 3
  return out.set(
    xyz[a]! + (xyz[b]! - xyz[a]!) * f,
    xyz[a + 1]! + (xyz[b + 1]! - xyz[a + 1]!) * f,
    xyz[a + 2]! + (xyz[b + 2]! - xyz[a + 2]!) * f,
  )
}

function dynamicLine(color: number): Line {
  const l = new Line(new BufferGeometry(), new LineBasicMaterial({ color }))
  l.frustumCulled = false // bounds change with every update
  l.visible = false
  return l
}

function setPositions(l: Line, xyz: ArrayLike<number>): void {
  l.geometry.setAttribute('position', new Float32BufferAttribute(Array.from(xyz), 3))
  l.visible = xyz.length >= 6
}

function ring(radius: number, color: number, segments = 128): LineLoop {
  const pts: number[] = []
  for (let i = 0; i < segments; i++) {
    const t = (i / segments) * Math.PI * 2
    pts.push(Math.cos(t) * radius, Math.sin(t) * radius, 0)
  }
  const geometry = new BufferGeometry()
  geometry.setAttribute('position', new Float32BufferAttribute(pts, 3))
  return new LineLoop(geometry, new LineBasicMaterial({ color }))
}
