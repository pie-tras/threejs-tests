import {
  BufferAttribute,
  BufferGeometry,
  CanvasTexture,
  Color,
  DynamicDrawUsage,
  Float32BufferAttribute,
  Group,
  Line,
  LineBasicMaterial,
  LineDashedMaterial,
  LineLoop,
  Points,
  PointsMaterial,
  type Texture,
  type Vector3,
} from 'three'
import { osculatingOrbitPoints } from './orbit-math'
import { disposeObject, setLayerDeep, setLinePositions } from '../core/util'
import { LAYER } from '../core/hdr-pipeline'

export interface SatelliteStyle {
  color: number | string
  /** Marker diameter in CSS pixels (constant on screen). Default 9. */
  markerPx?: number
}

/** Vertices around the osculating orbit loop. */
const ORBIT_SEGMENTS = 256

/**
 * A spacecraft from an OEM (EME2000 km, added to the scene root):
 *   - marker: constant-pixel-size dot. In the satellite colour at an interpolated
 *     OEM position; in the estimate tint when extrapolated (two-body) past the data
 *   - data path (solid, satellite colour): the OEM's own states, ± half an orbit
 *   - propagated orbit (dashed, lighter tint): the osculating two-body ellipse
 *     through a state — where the craft would go with no perturbations. Overlaying
 *     the data path shows how far real motion (J2, drag, …) departs from it.
 */
export class Satellite {
  readonly object = new Group()
  /** The style colour as given, for change detection. */
  readonly color: string

  private readonly marker: Points
  private readonly dataColor: Color
  private readonly estimateColor: Color
  private readonly path: Line
  private readonly orbit: LineLoop
  private readonly orbitXyz = new Float32Array(ORBIT_SEGMENTS * 3)

  constructor(
    readonly key: string,
    style: SatelliteStyle,
  ) {
    this.color = String(style.color)
    const color = new Color(style.color)
    // Lighter tint + dashes / tinted marker: clearly "estimated", not data.
    const tint = color.clone().lerp(new Color(0xffffff), 0.45)
    this.dataColor = color
    this.estimateColor = tint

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
      new LineBasicMaterial({ color, transparent: true, opacity: 0.9 }),
    )
    this.path.name = `sat-${key}-path`
    this.path.visible = false

    this.orbit = new LineLoop(
      new BufferGeometry(),
      new LineDashedMaterial({
        color: tint,
        dashSize: 220,
        gapSize: 160,
        transparent: true,
        opacity: 0.6,
      }),
    )
    this.orbit.name = `sat-${key}-orbit`
    this.orbit.visible = false

    this.object.name = `sat-${key}`
    this.object.add(this.orbit, this.path, this.marker)
    // Drawn after tone mapping in their exact colours (see HdrPipeline).
    setLayerDeep(this.object, LAYER.OVERLAY)
  }

  /**
   * Position the marker (EME2000 km). 'data': interpolated from the OEM;
   * 'estimated': two-body extrapolation past the data (tinted).
   */
  setMarker(positionKm: Vector3, kind: 'data' | 'estimated'): void {
    this.marker.position.copy(positionKm)
    ;(this.marker.material as PointsMaterial).color.copy(
      kind === 'data' ? this.dataColor : this.estimateColor,
    )
    this.marker.visible = true
  }

  /** Marker position (EME2000 km), or null while hidden. Live: don't keep it. */
  get markerPosition(): Readonly<Vector3> | null {
    return this.marker.visible ? this.marker.position : null
  }

  /** Replace the data path polyline (packed xyz, EME2000 km). */
  setPath(xyz: Float32Array): void {
    setLinePositions(this.path, xyz)
  }

  /** Rebuild the osculating orbit through state (r, v), EME2000 km & km/s. */
  setOrbitFromState(r: Vector3, v: Vector3): void {
    const n = osculatingOrbitPoints(r, v, this.orbitXyz)
    if (n === 0) {
      this.orbit.visible = false
      return
    }
    setLinePositions(this.orbit, this.orbitXyz, n)
    updateLineDistances(this.orbit, n)
  }

  hide(): void {
    this.marker.visible = false
    this.path.visible = false
    this.orbit.visible = false
  }

  dispose(): void {
    this.object.removeFromParent()
    // The disc texture is shared between satellites; don't dispose it with the material.
    const mat = this.marker.material as PointsMaterial
    mat.map = null
    disposeObject(this.object)
  }
}

/** Dash distances for a closed loop, reusing the attribute (cf. computeLineDistances). */
function updateLineDistances(line: Line, count: number): void {
  const geometry = line.geometry
  const pos = geometry.getAttribute('position')
  let attr = geometry.getAttribute('lineDistance') as BufferAttribute | undefined
  if (!attr || attr.count < pos.count) {
    attr = new BufferAttribute(new Float32Array(pos.count), 1)
    attr.setUsage(DynamicDrawUsage)
    geometry.setAttribute('lineDistance', attr)
  }
  const d = attr.array as Float32Array
  d[0] = 0
  for (let i = 1; i < count; i++) {
    const dx = pos.getX(i) - pos.getX(i - 1)
    const dy = pos.getY(i) - pos.getY(i - 1)
    const dz = pos.getZ(i) - pos.getZ(i - 1)
    d[i] = d[i - 1]! + Math.sqrt(dx * dx + dy * dy + dz * dz)
  }
  attr.needsUpdate = true
}

let _disc: Texture | null = null

/** Shared round-point sprite (Points are square by default). Never dispose it. */
export function discTexture(): Texture {
  if (_disc) return _disc
  const size = 64
  const canvas = document.createElement('canvas')
  canvas.width = canvas.height = size
  const ctx = canvas.getContext('2d')
  if (!ctx) throw new Error('2D canvas unavailable for the satellite marker sprite')
  ctx.fillStyle = '#fff'
  ctx.beginPath()
  ctx.arc(size / 2, size / 2, size / 2 - 2, 0, Math.PI * 2)
  ctx.fill()
  _disc = new CanvasTexture(canvas)
  return _disc
}
