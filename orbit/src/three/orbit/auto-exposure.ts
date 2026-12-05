import { MathUtils, Vector3, type PerspectiveCamera } from 'three'

/**
 * Analytic auto-exposure: instead of reading the rendered image back from the GPU,
 * the meter casts a coarse grid of view rays against the Earth and Moon spheres on
 * the CPU and estimates how much light the frame holds (in scene radiance, where a
 * sunlit white surface = 1). Cheap enough to run every frame, never stalls the GPU.
 *
 * The exposure then only ever opens up from the user's reference (0 EV = sunlit
 * Earth correctly exposed): with lit ground in view the stars sink below black; as
 * it leaves the frame (night side, deep space) exposure rises and they come out,
 * eased like an eye or camera adapting.
 */

/** Rough linear albedos (what the shaders' textures average to). */
const EARTH_DAY_ALBEDO = 0.2
const MOON_ALBEDO = 0.12
/** Night side: city lights and the trace of day map the shader keeps, averaged. */
const EARTH_NIGHT_RADIANCE = 0.004
/**
 * The Sun in frame (unoccluded) counts like this much mean radiance: its disc is
 * tiny, but its glare dominates the picture, so a camera would stop down.
 */
const SUN_IN_FRAME_RADIANCE = 0.0075

/** Mean frame radiance at and above which the exposure stays at the reference (0 EV). */
const REFERENCE_RADIANCE = 0.03
/** Only half the metered difference is applied (keeps a lit crescent from blowing out). */
const METER_GAIN = 0.5
/** Furthest the exposure opens up (stops). */
export const AUTO_EV_MAX = 3

/** Adaptation time constants (s): darkening is quicker than opening up, as for the eye. */
const TAU_DARKEN_S = 0.25
const TAU_BRIGHTEN_S = 0.5
/** Snap when this close (stops); also the "still adapting, keep rendering" threshold. */
const SETTLED_EV = 0.01

const GRID_X = 24
const GRID_Y = 14

export interface MeterScene {
  camera: PerspectiveCamera
  /** Unit vector towards the Sun (world). */
  sunDirection: Vector3
  earthRadiusKm: number
  /** Moon centre (world, km), or null if not placed yet. */
  moonPositionKm: Vector3 | null
  moonRadiusKm: number
  /** Sun centre (world, km), or null if not placed yet. */
  sunPositionKm: Vector3 | null
  sunRadiusKm: number
}

const _origin = new Vector3()
const _dir = new Vector3()
const _hit = new Vector3()
const _toSun = new Vector3()
const _toBody = new Vector3()
const _ndc = new Vector3()

/** Distance along a unit ray to the first hit of a sphere, or Infinity. */
function raySphere(origin: Vector3, dir: Vector3, center: Vector3, radius: number): number {
  _toBody.subVectors(origin, center)
  const b = _toBody.dot(dir)
  const c = _toBody.lengthSq() - radius * radius
  const disc = b * b - c
  if (disc < 0) return Infinity
  const s = Math.sqrt(disc)
  const t = -b - s
  if (t > 0) return t
  return -b + s > 0 ? 0 : Infinity // inside: hits at once
}

const ORIGIN = new Vector3()

/**
 * Fraction of the Sun's disc (0..1) not hidden by a sphere, seen from `eye`, from
 * the angular separation of the two centres against the sum / difference of their
 * angular radii (a smooth ramp; exact enough for fading glare).
 */
export function sunUncovered(
  eye: Vector3,
  sunPositionKm: Vector3,
  sunRadiusKm: number,
  center: Vector3,
  radiusKm: number,
): number {
  _toSun.subVectors(sunPositionKm, eye)
  const dSun = _toSun.length()
  _toBody.subVectors(center, eye)
  const dBody = _toBody.length()
  if (dBody <= radiusKm) return 0 // inside the body
  if (dBody > dSun) return 1 // body beyond the Sun
  const sep = _toSun.angleTo(_toBody)
  const rSun = Math.asin(Math.min(sunRadiusKm / dSun, 1))
  const rBody = Math.asin(radiusKm / dBody)
  return MathUtils.smoothstep(sep, rBody - rSun, rBody + rSun)
}

export class AutoExposure {
  /** Current adapted exposure offset (stops, 0..AUTO_EV_MAX). */
  ev = 0
  /** Last metered target (stops). */
  target = 0
  private lastMs = -1

  /** Mean scene radiance over the frame (sunlit white = 1). */
  meter(s: MeterScene): number {
    const cam = s.camera
    cam.updateMatrixWorld()
    cam.getWorldPosition(_origin)
    const moon = s.moonPositionKm
    let sum = 0
    for (let j = 0; j < GRID_Y; j++) {
      for (let i = 0; i < GRID_X; i++) {
        _dir
          .set(((i + 0.5) / GRID_X) * 2 - 1, ((j + 0.5) / GRID_Y) * 2 - 1, 0.5)
          .unproject(cam)
          .sub(_origin)
          .normalize()
        const tEarth = raySphere(_origin, _dir, ORIGIN, s.earthRadiusKm)
        const tMoon = moon ? raySphere(_origin, _dir, moon, s.moonRadiusKm) : Infinity
        if (tEarth === Infinity && tMoon === Infinity) continue // space: ~black
        if (tEarth <= tMoon) {
          _hit.copy(_dir).multiplyScalar(tEarth).add(_origin).normalize()
          const cos = _hit.dot(s.sunDirection)
          sum += cos > 0 ? EARTH_DAY_ALBEDO * cos : EARTH_NIGHT_RADIANCE
        } else if (moon) {
          _hit.copy(_dir).multiplyScalar(tMoon).add(_origin).sub(moon).normalize()
          sum += MOON_ALBEDO * Math.max(_hit.dot(s.sunDirection), 0)
        }
      }
    }
    let mean = sum / (GRID_X * GRID_Y)
    if (s.sunPositionKm) mean += SUN_IN_FRAME_RADIANCE * sunInFrame(s, s.sunPositionKm, _origin)
    return mean
  }

  /** Exposure offset (stops) for a metered mean radiance. */
  static targetEv(meanRadiance: number): number {
    const ev = METER_GAIN * Math.log2(REFERENCE_RADIANCE / Math.max(meanRadiance, 1e-6))
    return MathUtils.clamp(ev, 0, AUTO_EV_MAX)
  }

  /**
   * Meter and step the adaptation (call once per rendered frame). Returns true
   * while still adapting, i.e. more frames are needed.
   */
  update(s: MeterScene, nowMs = performance.now()): boolean {
    this.target = AutoExposure.targetEv(this.meter(s))
    if (this.lastMs < 0) {
      this.ev = this.target // first frame: start adapted
    } else {
      const dt = Math.min((nowMs - this.lastMs) / 1000, 0.1)
      const tau = this.target < this.ev ? TAU_DARKEN_S : TAU_BRIGHTEN_S
      this.ev += (this.target - this.ev) * (1 - Math.exp(-dt / tau))
    }
    this.lastMs = nowMs
    if (Math.abs(this.target - this.ev) < SETTLED_EV) {
      this.ev = this.target
      return false
    }
    return true
  }

  /** Forget the history: the next update starts adapted. */
  reset(): void {
    this.lastMs = -1
    this.ev = 0
  }
}

/** How much of the Sun is in frame and unhidden by Earth / Moon (0..1). */
function sunInFrame(s: MeterScene, sun: Vector3, eye: Vector3): number {
  _ndc.copy(sun).project(s.camera)
  // Behind the camera, or off screen (with a margin for the glare around it).
  if (_ndc.z > 1 || Math.abs(_ndc.x) > 1.1 || Math.abs(_ndc.y) > 1.1) return 0
  let v = sunUncovered(eye, sun, s.sunRadiusKm, ORIGIN, s.earthRadiusKm)
  if (s.moonPositionKm && v > 0) {
    v *= sunUncovered(eye, sun, s.sunRadiusKm, s.moonPositionKm, s.moonRadiusKm)
  }
  return v
}
