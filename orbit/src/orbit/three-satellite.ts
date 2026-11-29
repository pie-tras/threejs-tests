import {
  BufferGeometry,
  CanvasTexture,
  Color,
  Float32BufferAttribute,
  Group,
  Line,
  LineBasicMaterial,
  Points,
  PointsMaterial,
  type Texture,
  type Vector3,
} from 'three'
import { disposeObject } from './three-util'

export interface SatelliteStyle {
  color: number | string
  /** Marker diameter in CSS pixels (constant on screen). Default 9. */
  markerPx?: number
}

/**
 * A spacecraft from an OEM: a constant-pixel-size marker at its current position
 * and its orbit path (± half a period around now). EME2000 km, so it's added to the
 * scene root directly.
 */
export class Satellite {
  readonly object = new Group()
  /** The style colour as given, for change detection. */
  readonly color: string

  private readonly marker: Points
  private readonly path: Line

  constructor(
    readonly key: string,
    style: SatelliteStyle,
  ) {
    this.color = String(style.color)
    const color = new Color(style.color)

    const markerGeom = new BufferGeometry()
    markerGeom.setAttribute('position', new Float32BufferAttribute([0, 0, 0], 3))
    this.marker = new Points(
      markerGeom,
      new PointsMaterial({
        color,
        size: style.markerPx ?? 9,
        sizeAttenuation: false, // constant on-screen size; true scale would be invisible
        map: discTexture(),
        alphaTest: 0.5,
      }),
    )
    this.marker.name = `sat-${key}-marker`
    this.marker.frustumCulled = false // moves every update
    this.marker.renderOrder = 1 // over its own path

    this.path = new Line(
      new BufferGeometry(),
      new LineBasicMaterial({ color, transparent: true, opacity: 0.75 }),
    )
    this.path.name = `sat-${key}-path`
    this.path.frustumCulled = false

    this.object.name = `sat-${key}`
    this.object.add(this.path, this.marker)
    this.object.visible = false
  }

  /** Position the marker (EME2000 km). */
  setPosition(positionKm: Vector3): void {
    this.marker.position.copy(positionKm)
  }

  /** Replace the path polyline (packed xyz, EME2000 km). */
  setPath(xyz: Float32Array): void {
    this.path.geometry.setAttribute('position', new Float32BufferAttribute(xyz, 3))
    this.path.visible = xyz.length >= 6
  }

  setVisible(visible: boolean): void {
    this.object.visible = visible
  }

  dispose(): void {
    this.object.removeFromParent()
    // The disc texture is shared between satellites; don't dispose it with the material.
    const mat = this.marker.material as PointsMaterial
    mat.map = null
    disposeObject(this.object)
  }
}

let _disc: Texture | null = null

/** Shared round-point sprite (Points are square by default). */
function discTexture(): Texture {
  if (_disc) return _disc
  const size = 64
  const canvas = document.createElement('canvas')
  canvas.width = canvas.height = size
  const ctx = canvas.getContext('2d')!
  ctx.fillStyle = '#fff'
  ctx.beginPath()
  ctx.arc(size / 2, size / 2, size / 2 - 2, 0, Math.PI * 2)
  ctx.fill()
  _disc = new CanvasTexture(canvas)
  return _disc
}
