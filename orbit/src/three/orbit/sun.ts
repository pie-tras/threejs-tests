import {
  Color,
  type Camera,
  DirectionalLight,
  Group,
  Mesh,
  MeshBasicMaterial,
  SphereGeometry,
  Vector3,
} from 'three'
import { disposeObject } from '../core/util'

export const SUN_RADIUS_KM = 695_700

export interface SunOptions {
  /**
   * Distance from the camera at which the Sun sphere is drawn, km. Must be beyond
   * every other object (incl. the Moon from any camera position) and inside the
   * camera's far plane. Default 2,000,000.
   */
  renderDistanceKm?: number
  lightIntensity?: number
  /**
   * Disc brightness in the HDR scene's units (a sunlit white surface ~ 1). The real
   * ratio is ~1e5; this is enough to saturate and bloom while staying well inside
   * half-float range. Default SUN_DISC_RADIANCE.
   */
  radiance?: number
}

export const SUN_DISC_RADIANCE = 300

const _toSun = new Vector3()
const _camPos = new Vector3()

/**
 * The Sun as seen from the scene: a white sphere plus a directional light.
 *
 * Drawing the Sun at its true distance (~1.5e8 km) would force a huge far plane and
 * wreck depth precision for everything near Earth. Instead the sphere is placed
 * along the true camera→Sun direction at `renderDistanceKm` from the camera, and
 * scaled so it subtends the Sun's exact angular size from the camera — visually
 * identical to the real thing, including parallax and occlusion by Earth.
 *
 * The directional light shines along the Sun→Earth vector (light is effectively
 * parallel at Earth's scale).
 */
export class Sun {
  readonly object = new Group()
  readonly light: DirectionalLight
  /** True Sun position relative to Earth's centre (EME2000, km). */
  readonly positionKm = new Vector3()

  private readonly mesh: Mesh
  private readonly renderDistanceKm: number

  constructor(options: SunOptions = {}) {
    this.renderDistanceKm = options.renderDistanceKm ?? 2_000_000

    this.mesh = new Mesh(
      new SphereGeometry(1, 32, 16),
      new MeshBasicMaterial({
        color: new Color().setScalar(options.radiance ?? SUN_DISC_RADIANCE),
      }),
    )
    this.mesh.name = 'sun'
    // Placement depends on the camera, so it happens just before drawing; the
    // pre-placement bounds would be wrong for culling.
    this.mesh.frustumCulled = false
    this.mesh.onBeforeRender = (_r, _s, camera) => this.placeForCamera(camera)

    // Directional light: shines from `position` toward `target` (origin = Earth).
    this.light = new DirectionalLight(0xffffff, options.lightIntensity ?? Math.PI)
    this.light.name = 'sun-light'

    this.object.name = 'sun'
    this.object.add(this.mesh, this.light, this.light.target)
    this.object.visible = false // until the first position arrives
  }

  /** Set the true Sun position relative to Earth's centre (EME2000, km). */
  setPosition(positionKm: Vector3): void {
    this.positionKm.copy(positionKm)
    // Only the direction matters for a directional light; keep it at unit distance.
    this.light.position.copy(positionKm).normalize()
    this.light.target.position.set(0, 0, 0)
    this.object.visible = true
  }

  private placeForCamera(camera: Camera): void {
    camera.getWorldPosition(_camPos)
    _toSun.subVectors(this.positionKm, _camPos)
    const trueDistance = _toSun.length()
    if (trueDistance === 0) return
    const d = this.renderDistanceKm
    // A sphere of radius r at distance D subtends asin(r / D); match the real
    // asin(R_sun / trueDistance) exactly with r = D * R_sun / trueDistance.
    this.mesh.position.copy(_camPos).addScaledVector(_toSun, d / trueDistance)
    this.mesh.scale.setScalar((d * SUN_RADIUS_KM) / trueDistance)
    this.mesh.updateMatrixWorld()
  }

  dispose(): void {
    this.object.removeFromParent()
    this.light.dispose()
    disposeObject(this.object)
  }
}
