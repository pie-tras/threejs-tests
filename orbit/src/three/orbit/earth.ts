import { Group, Mesh, SphereGeometry, type Quaternion } from 'three'
import { applyColorMap, createEarthDayMaterial, loadColorTexture } from './materials'
import { disposeObject } from '../core/util'
import { EARTH_RADIUS_KM } from './frames'

export interface EarthOptions {
  /** URL of the equirectangular day texture. */
  dayTextureUrl: string
  anisotropy?: number
  radius?: number
  widthSegments?: number
  heightSegments?: number
}

/**
 * Textured Earth globe in a Z-up, body-fixed (ECEF-like) frame:
 *   +X → 0° lon on the equator, +Y → 90°E, +Z → north pole.
 *
 * `object` is the Earth's body-fixed frame, oriented in the EME2000 world frame by
 * `setOrientation` (ANISE ITRF93 → EME2000 rotation). Anything parented to `object`
 * (ground stations, etc.) follows Earth's rotation.
 */
export class Earth {
  readonly object = new Group()
  /** Resolves once the day texture is applied (or rejects if it failed to load). */
  readonly ready: Promise<void>

  private readonly material = createEarthDayMaterial()
  private disposed = false

  constructor(options: EarthOptions) {
    const radius = options.radius ?? EARTH_RADIUS_KM
    const geometry = new SphereGeometry(
      radius,
      options.widthSegments ?? 128,
      options.heightSegments ?? 64,
    )
    const mesh = new Mesh(geometry, this.material)
    mesh.name = 'earth-surface'
    // SphereGeometry is Y-up with u=0.5 (0° lon) on +X. Rotating +90° about X takes
    // its poles onto Z and 90°E onto +Y, giving the frame described above.
    mesh.rotation.x = Math.PI / 2

    this.object.name = 'earth'
    this.object.add(mesh)

    this.ready = loadColorTexture(options.dayTextureUrl, { anisotropy: options.anisotropy }).then(
      (texture) => {
        if (this.disposed) {
          texture.dispose()
          return
        }
        applyColorMap(this.material, texture)
      },
    )
  }

  /** Set the body-fixed → EME2000 rotation. */
  setOrientation(q: Quaternion): void {
    this.object.quaternion.copy(q)
  }

  dispose(): void {
    this.disposed = true
    this.object.removeFromParent()
    disposeObject(this.object)
  }
}
