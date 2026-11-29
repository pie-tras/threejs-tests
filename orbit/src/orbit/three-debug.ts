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
import { disposeObject, EARTH_RADIUS_KM } from './three-util'

/** Mean obliquity of the ecliptic at J2000 (IAU 2006): 84381.406″. */
export const OBLIQUITY_J2000_RAD = ((84381.406 / 3600) * Math.PI) / 180

export const DEBUG_COLORS = {
  /** Earth's spin axis + equator, from the live ephemeris orientation. */
  earth: 0x00e5ff,
  /** EME2000 Z axis (J2000 mean pole), fixed. */
  j2000: 0x9e9e9e,
  /** Ecliptic pole + ecliptic plane (the Sun's apparent yearly path). */
  ecliptic: 0xffd54f,
  /** Earth → Sun direction. */
  sun: 0xff9800,
} as const

/**
 * Geometry overlay for checking frames by eye.
 *
 * In EME2000 the J2000 pole is Z, so Earth's spin axis sits ~on Z (it drifts only by
 * precession/nutation, ~0.4° by the 2020s). Earth's 23.44° tilt shows up as the
 * ecliptic being inclined to the equator: the angle between the cyan equator ring
 * and the yellow ecliptic ring. The orange Sun line should always lie in the
 * ecliptic ring.
 *
 * `body` must be parented to Earth's body-fixed object; `world` lives in EME2000.
 */
export class DebugOverlay {
  readonly world = new Group()
  readonly body = new Group()

  private readonly sunLine: Line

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

    this.world.add(j2000, ecliptic, this.sunLine)
    this.setVisible(false)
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
