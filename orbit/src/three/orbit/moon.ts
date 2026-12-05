import {
  Group,
  Mesh,
  MeshLambertMaterial,
  SphereGeometry,
  type Quaternion,
  type Vector3,
} from 'three'
import { disposeObject } from '../core/util'
import { LAYER } from '../core/hdr-pipeline'

/** IAU mean lunar radius. */
export const MOON_RADIUS_KM = 1737.4

/**
 * Physically sized and placed Moon, lit by the Sun's directional light (so phases
 * come out right).
 *
 * `object` is the Moon's body-fixed frame (MOON_ME: +X → mean sub-Earth point at
 * 0° lon, +Z → north pole), positioned and oriented in EME2000 by the ephemeris.
 * The mesh uses the same UV convention as Earth, so an equirectangular lunar map
 * (0° lon at the centre) can be dropped onto `material.map` later.
 */
export class Moon {
  readonly object = new Group()
  readonly material = new MeshLambertMaterial({ color: 0x9e9e9e })

  constructor(radiusKm = MOON_RADIUS_KM) {
    const mesh = new Mesh(new SphereGeometry(radiusKm, 64, 32), this.material)
    mesh.name = 'moon-surface'
    mesh.layers.enable(LAYER.OCCLUDER) // hides orbit lines behind it (HdrPipeline)
    // SphereGeometry is Y-up with u=0.5 on +X; +90° about X puts the poles on Z.
    mesh.rotation.x = Math.PI / 2

    this.object.name = 'moon'
    this.object.add(mesh)
    this.object.visible = false // until the first ephemeris sample arrives
  }

  /** Position relative to Earth's centre (EME2000, km). */
  setPosition(positionKm: Vector3): void {
    this.object.position.copy(positionKm)
    this.object.visible = true
  }

  /** Body-fixed → EME2000 rotation. */
  setOrientation(q: Quaternion): void {
    this.object.quaternion.copy(q)
  }

  dispose(): void {
    this.object.removeFromParent()
    disposeObject(this.object)
  }
}
