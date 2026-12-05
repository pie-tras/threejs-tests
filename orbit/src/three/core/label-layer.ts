import { Vector3, type Camera } from 'three'
import type { Viewport } from './viewport'

/** Where a label goes: a world point, or a function evaluated every render (null hides). */
export type LabelAnchor = Readonly<Vector3> | (() => Readonly<Vector3> | null)

/** True when something blocks the line of sight from the camera to `point` (world). */
export type Occluder = (point: Readonly<Vector3>, camera: Readonly<Vector3>) => boolean

interface Label {
  el: HTMLElement
  anchor: LabelAnchor | null
}

/**
 * Positions host-provided HTML elements at world points, updated on every render
 * (so they follow pan / zoom / resize exactly).
 *
 * The scene stays UI-agnostic: the host renders the label markup (icons, text,
 * styling) into an absolutely positioned layer over the canvas, tags each element
 * with `data-label="<id>"`, and calls `scan(layer)`; the scene only sets each
 * element's `transform` (its top-left goes to the projected point — centre it with
 * CSS) and `visibility`. Labels whose point is off screen or behind the camera are
 * hidden. Labels blocked by the `occluder` are hidden too, unless the element has
 * `data-label-occluded="show"`: then it stays visible and gets a `data-occluded`
 * attribute while blocked, for the host to style (e.g. greyed out).
 */
export class LabelLayer {
  /** Optional line-of-sight test (e.g. "behind the Earth"). */
  occluder: Occluder | null = null

  private readonly labels = new Map<string, Label>()
  private readonly anchors = new Map<string, LabelAnchor | null>()

  constructor(
    private readonly viewport: Viewport,
    private readonly camera: Camera,
  ) {}

  /** Bind every `[data-label]` element under `root` by id; unbind ids no longer present. */
  scan(root: HTMLElement): void {
    const seen = new Set<string>()
    for (const el of root.querySelectorAll<HTMLElement>('[data-label]')) {
      const id = el.dataset['label']
      if (id === undefined || id === '') continue
      seen.add(id)
      el.style.position = 'absolute'
      el.style.left = '0'
      el.style.top = '0'
      el.style.willChange = 'transform'
      this.labels.set(id, { el, anchor: this.anchors.get(id) ?? null })
    }
    for (const id of this.labels.keys()) if (!seen.has(id)) this.labels.delete(id)
    this.viewport.requestRender()
  }

  /**
   * Anchor label `id` (null hides it). A Vector3 is copied; a function is called on
   * every render. Takes effect on the next render.
   */
  setPosition(id: string, anchor: LabelAnchor | null): void {
    const a = anchor === null || typeof anchor === 'function' ? anchor : anchor.clone()
    this.anchors.set(id, a)
    const label = this.labels.get(id)
    if (label) label.anchor = a
  }

  /** Project and place every label; call just before rendering. */
  update(): void {
    const { width, height } = this.viewport.size
    // Runs before renderer.render(), which is where three refreshes the camera's
    // world matrix. Refresh it here: the cached one can be stale — e.g. MapControls'
    // zoom-to-cursor update caches the camera mid-update, before a host clamps the
    // position back — and labels would follow that phantom camera while drawn content
    // doesn't.
    this.camera.updateMatrixWorld()
    _cam.setFromMatrixPosition(this.camera.matrixWorld)
    for (const { el, anchor } of this.labels.values()) {
      const pos = typeof anchor === 'function' ? anchor() : anchor
      if (!pos || width <= 0 || height <= 0) {
        el.style.visibility = 'hidden'
        continue
      }
      const occluded = this.occluder?.(pos, _cam) === true
      if (occluded && el.dataset['labelOccluded'] !== 'show') {
        el.style.visibility = 'hidden'
        continue
      }
      if (occluded !== el.hasAttribute('data-occluded'))
        el.toggleAttribute('data-occluded', occluded)
      _ndc.copy(pos).project(this.camera)
      const inside = Math.abs(_ndc.x) <= 1.05 && Math.abs(_ndc.y) <= 1.05 && _ndc.z <= 1
      el.style.visibility = inside ? 'visible' : 'hidden'
      if (!inside) continue
      const x = ((_ndc.x + 1) / 2) * width
      const y = ((1 - _ndc.y) / 2) * height
      el.style.transform = `translate(${x.toFixed(1)}px, ${y.toFixed(1)}px)`
    }
  }

  clear(): void {
    this.labels.clear()
    this.anchors.clear()
  }
}

/**
 * Occluder for a sphere at the origin: the segment camera → point passes through
 * it before reaching the point. Points on (or just above) the surface facing the
 * camera stay visible; give `radius` a hair under the drawn sphere's.
 */
export function sphereOccluder(radius: number): Occluder {
  const r2 = radius * radius
  return (p, c) => {
    // |c + t(p − c)|² = r², look for a root with 0 < t < 1.
    const dx = p.x - c.x
    const dy = p.y - c.y
    const dz = p.z - c.z
    const a = dx * dx + dy * dy + dz * dz
    const b = 2 * (c.x * dx + c.y * dy + c.z * dz)
    const k = c.x * c.x + c.y * c.y + c.z * c.z - r2
    const disc = b * b - 4 * a * k
    if (disc <= 0 || a === 0) return false
    const sq = Math.sqrt(disc)
    const t1 = (-b - sq) / (2 * a)
    const t2 = (-b + sq) / (2 * a)
    return (t1 > 0 && t1 < 1) || (t2 > 0 && t2 < 1 && k < 0)
  }
}

const _ndc = new Vector3()
const _cam = new Vector3()
