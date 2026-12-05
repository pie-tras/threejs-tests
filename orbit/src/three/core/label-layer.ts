import { Vector3, type Camera } from 'three'
import type { Viewport } from './viewport'

interface Label {
  el: HTMLElement
  /** World position, or null when hidden. */
  pos: Vector3 | null
}

/**
 * Positions host-provided HTML elements at world points, updated on every render
 * (so they follow pan / zoom / resize exactly).
 *
 * The scene stays UI-agnostic: the host renders the label markup (icons, text,
 * styling) into an absolutely positioned layer over the canvas, tags each element
 * with `data-label="<id>"`, and calls `scan(layer)`; the scene only sets each
 * element's `transform` (its top-left goes to the projected point — centre it with
 * CSS) and `visibility`.
 */
export class LabelLayer {
  private readonly labels = new Map<string, Label>()
  private readonly positions = new Map<string, Vector3 | null>()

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
      this.labels.set(id, { el, pos: this.positions.get(id) ?? null })
    }
    for (const id of this.labels.keys()) if (!seen.has(id)) this.labels.delete(id)
    this.viewport.requestRender()
  }

  /** Place label `id` at a world point (null hides it). Takes effect on the next render. */
  setPosition(id: string, pos: Vector3 | null): void {
    const copy = pos ? pos.clone() : null
    this.positions.set(id, copy)
    const label = this.labels.get(id)
    if (label) label.pos = copy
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
    for (const { el, pos } of this.labels.values()) {
      if (!pos || width <= 0 || height <= 0) {
        el.style.visibility = 'hidden'
        continue
      }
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
    this.positions.clear()
  }
}

const _ndc = new Vector3()
