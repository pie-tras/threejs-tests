import { Color, Scene, type Camera } from 'three'
import { LabelLayer } from './label-layer'
import { StatsOverlay } from './stats-overlay'
import { disposeObject } from './util'
import { Viewport, type ViewportOptions } from './viewport'

export interface SceneViewOptions extends ViewportOptions {
  /** Clear colour; ignored when `alpha` is set (the page shows through). Default black. */
  background?: number | undefined
  /** Show the performance overlay (Stats + renderer.info) in the view's corners. */
  stats?: boolean | undefined
}

/**
 * Minimal shape of three's camera controls (OrbitControls, MapControls, …) that
 * `bindControls` needs.
 */
export interface ControlsLike {
  update(deltaTime?: number | null): boolean
  addEventListener(type: 'change', listener: () => void): void
  removeEventListener(type: 'change', listener: () => void): void
  dispose(): void
}

/**
 * Base for a self-contained three.js view: one container element, one Viewport
 * (renderer, sizing, on-demand loop), one Scene and one Camera.
 *
 * Subclasses build their content in the constructor and expose domain methods
 * (setTime, setImage, …). Hosts (Vue, React, plain DOM) only create and dispose
 * views — see `vue/useSceneView`. Everything a subclass registers with `onDispose`
 * or `bindControls` is torn down by `dispose()`, in reverse order, followed by any
 * geometry/material/texture still left in the scene, then the renderer itself.
 */
export abstract class SceneView<C extends Camera = Camera> {
  readonly viewport: Viewport
  readonly scene = new Scene()
  readonly camera: C
  readonly statsOverlay: StatsOverlay
  /** HTML labels at world points (see LabelLayer); bind them with `bindLabels`. */
  readonly labels: LabelLayer

  protected disposed = false
  private readonly disposers: (() => void)[] = []

  protected constructor(container: HTMLElement, camera: C, options: SceneViewOptions = {}) {
    this.viewport = new Viewport(container, options)
    this.camera = camera
    if (options.alpha !== true) this.scene.background = new Color(options.background ?? 0x000000)
    this.statsOverlay = new StatsOverlay(this.viewport, container)
    this.statsOverlay.setVisible(options.stats ?? false)
    // Attach scene + camera now so the viewport sizes the camera immediately;
    // content added later by the subclass simply appears on the next render.
    this.viewport.setView(this.scene, this.camera)
    this.labels = new LabelLayer(this.viewport, camera)
    this.onDispose(this.viewport.onRender(() => this.labels.update(), null))
    this.onDispose(() => this.labels.clear())
  }

  get isDisposed(): boolean {
    return this.disposed
  }

  /** Mark the view dirty; it is drawn on the next animation frame. */
  requestRender(): void {
    this.viewport.requestRender()
  }

  /** Bind the `[data-label]` elements under `root` (call again after they change). */
  bindLabels(root: HTMLElement): void {
    this.labels.scan(root)
  }

  setStats(enabled: boolean): void {
    this.statsOverlay.setVisible(enabled)
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    for (let i = this.disposers.length - 1; i >= 0; i--) this.disposers[i]!()
    this.disposers.length = 0
    this.statsOverlay.dispose()
    disposeObject(this.scene) // anything a subclass didn't dispose itself
    this.viewport.dispose()
  }

  /** Run `fn` on dispose (reverse registration order). Returns `fn` for chaining. */
  protected onDispose<F extends () => void>(fn: F): F {
    this.disposers.push(fn)
    return fn
  }

  /**
   * Wire camera controls into the on-demand loop and lifecycle:
   *  - input handlers call controls.update() synchronously and emit 'change' — that
   *    update also records the "last" camera state, so a frame-loop update() would
   *    report no change (undamped wheel zoom would never be drawn without this);
   *  - damping glides only happen in the frame loop, where update() returns true
   *    while the camera is still moving.
   * Returns an unbind function that also disposes the controls (for rebuilding
   * them); otherwise they are disposed with the view.
   */
  protected bindControls(controls: ControlsLike): () => void {
    const onChange = (): void => this.viewport.requestRender()
    controls.addEventListener('change', onChange)
    const offFrame = this.viewport.onFrame((dt) => controls.update(dt))
    let bound = true
    const unbind = (): void => {
      if (!bound) return
      bound = false
      offFrame()
      controls.removeEventListener('change', onChange)
      controls.dispose()
    }
    this.onDispose(unbind)
    return unbind
  }
}
