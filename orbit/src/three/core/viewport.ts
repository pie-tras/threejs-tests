import {
  OrthographicCamera,
  PerspectiveCamera,
  WebGLRenderer,
  type Camera,
  type Scene,
} from 'three'

export interface ViewportSize {
  /** CSS pixels. */
  width: number
  height: number
  /** Drawing-buffer (device) pixels. */
  pixelWidth: number
  pixelHeight: number
  /** pixelWidth / width after the maxPixelRatio cap. */
  pixelRatio: number
}

export interface ViewportOptions {
  /** Cap on device pixels per CSS pixel; keeps 3x/4x displays affordable. Default 2. */
  maxPixelRatio?: number | undefined
  antialias?: boolean | undefined
  /** Transparent canvas so the host page shows through. Default false. */
  alpha?: boolean | undefined
}

/** Return true to request a render this frame. `dt` is seconds since last frame. */
export type FrameCallback = (dt: number) => boolean
export type ResizeCallback = (size: Readonly<ViewportSize>) => void
/** Called around every actual draw (not every animation frame — rendering is on demand). */
export type RenderCallback = () => void
/**
 * Replaces the default `renderer.render(scene, camera)` for each draw, e.g. for a
 * multi-pass (HDR / post-processing) pipeline.
 */
export type RenderFunction = (renderer: WebGLRenderer, scene: Scene, camera: Camera) => void

/**
 * Owns the WebGL renderer, its canvas, sizing and the render loop.
 *
 * Sizing rules (the part that usually goes wrong when embedding):
 *  - The container decides the size; the canvas never does. The canvas is absolutely
 *    positioned at 100% x 100% of the container, so changing its drawing buffer can
 *    never feed back into layout (no ResizeObserver loops, no grow-forever flexboxes).
 *  - A ResizeObserver watches the canvas in device pixels when the browser supports
 *    it, so the drawing buffer matches the screen 1:1 (sharp at fractional zoom).
 *  - On resize we render synchronously inside the observer callback. Observers fire
 *    after layout but before paint, so the resized frame is painted in the same
 *    frame as the layout change — no stretched or blank frames while dragging.
 *  - Camera projection is updated here, in one place, rather than by each consumer:
 *      PerspectiveCamera  → aspect = width / height
 *      OrthographicCamera → frustum spans the viewport in CSS pixels, centred on the
 *                           camera (1 world unit = 1 CSS px at zoom 1), so resizing
 *                           never rescales content; `camera.zoom` sets the scale.
 *  - A 0×0 container (display:none, detached by <KeepAlive>, collapsed) only marks
 *    the view hidden: the drawing buffer is kept, so showing it again is cheap.
 *
 * Rendering is on demand: a frame is drawn only when something requested it
 * (requestRender, a frame callback returning true, or a resize). The rAF loop is
 * stopped entirely while the canvas is scrolled off-screen.
 */
export class Viewport {
  readonly renderer: WebGLRenderer
  readonly canvas: HTMLCanvasElement
  readonly size: ViewportSize = {
    width: 0,
    height: 0,
    pixelWidth: 0,
    pixelHeight: 0,
    pixelRatio: 1,
  }

  private readonly container: HTMLElement
  private readonly maxPixelRatio: number
  private readonly frameCallbacks = new Set<FrameCallback>()
  private readonly resizeCallbacks = new Set<ResizeCallback>()
  private readonly beforeRenderCallbacks = new Set<RenderCallback>()
  private readonly afterRenderCallbacks = new Set<RenderCallback>()
  private readonly resizeObserver: ResizeObserver
  private readonly intersectionObserver: IntersectionObserver
  private readonly usesDevicePixelBox: boolean = true
  private dprQuery: MediaQueryList | null = null

  private scene: Scene | null = null
  private camera: Camera | null = null
  private renderFn: RenderFunction | null = null
  private dirty = true
  private looping = false
  private lastTime = 0
  private disposed = false

  constructor(container: HTMLElement, options: ViewportOptions = {}) {
    this.container = container
    this.maxPixelRatio = options.maxPixelRatio ?? 2

    this.renderer = new WebGLRenderer({
      antialias: options.antialias ?? true,
      alpha: options.alpha ?? false,
      powerPreference: 'high-performance',
    })
    // We size the drawing buffer in device pixels ourselves (see applySize), so
    // three's own pixel-ratio multiplication must stay at 1.
    this.renderer.setPixelRatio(1)
    // Count draw calls per frame, not per render() call (a pipeline makes several).
    this.renderer.info.autoReset = false

    this.canvas = this.renderer.domElement
    Object.assign(this.canvas.style, {
      position: 'absolute',
      inset: '0',
      width: '100%',
      height: '100%',
      display: 'block',
      touchAction: 'none',
      outline: 'none',
    } satisfies Partial<CSSStyleDeclaration>)

    if (getComputedStyle(container).position === 'static') container.style.position = 'relative'
    container.appendChild(this.canvas)

    this.canvas.addEventListener('webglcontextlost', this.onContextLost)
    this.canvas.addEventListener('webglcontextrestored', this.onContextRestored)

    // Initial size so the first frame isn't rendered at the 300x150 default.
    const rect = container.getBoundingClientRect()
    this.applyCssSize(rect.width, rect.height)

    this.resizeObserver = new ResizeObserver(this.handleResize)
    try {
      this.resizeObserver.observe(this.canvas, { box: 'device-pixel-content-box' })
    } catch {
      // Safari: no device-pixel-content-box. Fall back to CSS box * devicePixelRatio
      // and watch for DPR changes (browser zoom, moving between monitors) manually.
      this.usesDevicePixelBox = false
      this.resizeObserver.observe(this.canvas, { box: 'content-box' })
      this.watchPixelRatio()
    }

    this.intersectionObserver = new IntersectionObserver(this.onIntersect)
    this.intersectionObserver.observe(container)

    this.start()
  }

  /** Set what gets drawn. */
  setView(scene: Scene, camera: Camera): void {
    this.scene = scene
    this.camera = camera
    this.updateCamera()
    this.requestRender()
  }

  /** Draw with `fn` instead of a plain `renderer.render` (null restores the default). */
  setRenderFunction(fn: RenderFunction | null): void {
    this.renderFn = fn
    this.requestRender()
  }

  /** Mark the view dirty; it is drawn on the next animation frame. */
  requestRender(): void {
    this.dirty = true
  }

  /** Register a per-frame callback. Returns an unsubscribe function. */
  onFrame(cb: FrameCallback): () => void {
    this.frameCallbacks.add(cb)
    return () => this.frameCallbacks.delete(cb)
  }

  /** Register a resize callback (after the buffer and camera are updated). */
  onResize(cb: ResizeCallback): () => void {
    this.resizeCallbacks.add(cb)
    return () => this.resizeCallbacks.delete(cb)
  }

  /** Register callbacks around each draw (e.g. stats timing). Returns unsubscribe. */
  onRender(before: RenderCallback | null, after: RenderCallback | null): () => void {
    if (before) this.beforeRenderCallbacks.add(before)
    if (after) this.afterRenderCallbacks.add(after)
    return () => {
      if (before) this.beforeRenderCallbacks.delete(before)
      if (after) this.afterRenderCallbacks.delete(after)
    }
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.stop()
    this.resizeObserver.disconnect()
    this.intersectionObserver.disconnect()
    this.dprQuery?.removeEventListener('change', this.onPixelRatioChange)
    this.canvas.removeEventListener('webglcontextlost', this.onContextLost)
    this.canvas.removeEventListener('webglcontextrestored', this.onContextRestored)
    this.frameCallbacks.clear()
    this.resizeCallbacks.clear()
    this.beforeRenderCallbacks.clear()
    this.afterRenderCallbacks.clear()
    this.renderer.dispose()
    // Browsers cap live WebGL contexts (~16); release ours now instead of waiting
    // for GC, so hosts that mount/unmount the view repeatedly don't run out.
    this.renderer.forceContextLoss()
    this.canvas.remove()
    this.scene = null
    this.camera = null
  }

  // --- sizing -------------------------------------------------------------

  private readonly handleResize = (entries: ResizeObserverEntry[]): void => {
    const entry = entries[entries.length - 1]
    if (!entry || this.disposed) return

    const cssBox = entry.contentBoxSize[0]
    const width = cssBox ? cssBox.inlineSize : entry.contentRect.width
    const height = cssBox ? cssBox.blockSize : entry.contentRect.height

    // Only read the device box when observing it succeeded (Safari has none).
    const deviceBox = this.usesDevicePixelBox ? entry.devicePixelContentBoxSize[0] : undefined
    // The device box is exact (accounts for pixel snapping), but some environments
    // (e.g. headless DPR emulation) report CSS pixels there; only trust it when it
    // agrees with css * devicePixelRatio.
    const dpr = devicePixelRatio()
    if (
      deviceBox &&
      Math.abs(deviceBox.inlineSize - width * dpr) <= 2 &&
      Math.abs(deviceBox.blockSize - height * dpr) <= 2
    ) {
      this.applySize(width, height, deviceBox.inlineSize, deviceBox.blockSize)
    } else {
      this.applyCssSize(width, height)
    }
  }

  private applyCssSize(width: number, height: number): void {
    const dpr = devicePixelRatio()
    this.applySize(width, height, Math.round(width * dpr), Math.round(height * dpr))
  }

  private applySize(
    width: number,
    height: number,
    deviceWidth: number,
    deviceHeight: number,
  ): void {
    if (width <= 0 || height <= 0) {
      // Hidden (display:none / detached by <KeepAlive> / collapsed). Keep the buffer
      // and camera as they are; renderNow() skips while the size is zero.
      this.size.width = 0
      this.size.height = 0
      return
    }
    // Enforce the pixel-ratio cap on the exact device size.
    const ratio = deviceWidth / width
    const scale = ratio > this.maxPixelRatio ? this.maxPixelRatio / ratio : 1
    const pixelWidth = Math.max(1, Math.round(deviceWidth * scale))
    const pixelHeight = Math.max(1, Math.round(deviceHeight * scale))

    const s = this.size
    const bufferChanged = s.pixelWidth !== pixelWidth || s.pixelHeight !== pixelHeight
    if (!bufferChanged && s.width === width && s.height === height) return

    s.width = width
    s.height = height
    s.pixelWidth = pixelWidth
    s.pixelHeight = pixelHeight
    s.pixelRatio = width > 0 ? pixelWidth / width : 1

    // updateStyle=false: CSS size is owned by the stylesheet (100% of container).
    if (bufferChanged) this.renderer.setSize(pixelWidth, pixelHeight, false)
    this.updateCamera()
    this.resizeCallbacks.forEach((cb) => cb(s))

    // Resizing the buffer clears it; redraw now so this frame paints correctly.
    this.renderNow()
  }

  private updateCamera(): void {
    const { width, height } = this.size
    const cam = this.camera
    if (width <= 0 || height <= 0) return
    if (cam instanceof PerspectiveCamera) {
      cam.aspect = width / height
      cam.updateProjectionMatrix()
    } else if (cam instanceof OrthographicCamera) {
      cam.left = -width / 2
      cam.right = width / 2
      cam.top = height / 2
      cam.bottom = -height / 2
      cam.updateProjectionMatrix()
    }
  }

  private watchPixelRatio(): void {
    this.dprQuery?.removeEventListener('change', this.onPixelRatioChange)
    this.dprQuery = window.matchMedia(`(resolution: ${window.devicePixelRatio}dppx)`)
    this.dprQuery.addEventListener('change', this.onPixelRatioChange)
  }

  private readonly onPixelRatioChange = (): void => {
    if (this.disposed) return
    this.watchPixelRatio()
    this.applyCssSize(this.size.width, this.size.height)
  }

  // --- loop ---------------------------------------------------------------

  private start(): void {
    if (this.looping || this.disposed) return
    this.looping = true
    this.lastTime = 0
    this.dirty = true
    this.renderer.setAnimationLoop(this.frame)
  }

  private stop(): void {
    this.looping = false
    this.renderer.setAnimationLoop(null)
  }

  private readonly frame = (time: number): void => {
    const dt = this.lastTime > 0 ? Math.min((time - this.lastTime) / 1000, 0.1) : 0
    this.lastTime = time

    let needsRender = this.dirty
    for (const cb of this.frameCallbacks) {
      if (cb(dt)) needsRender = true
    }
    if (needsRender) this.renderNow()
  }

  private renderNow(): void {
    this.dirty = false
    if (!this.scene || !this.camera || this.size.width === 0 || this.size.height === 0) return
    this.beforeRenderCallbacks.forEach((cb) => cb())
    this.renderer.info.reset()
    if (this.renderFn) this.renderFn(this.renderer, this.scene, this.camera)
    else this.renderer.render(this.scene, this.camera)
    this.afterRenderCallbacks.forEach((cb) => cb())
  }

  private readonly onIntersect = (entries: IntersectionObserverEntry[]): void => {
    const entry = entries[entries.length - 1]
    if (!entry) return
    if (entry.isIntersecting) this.start()
    else this.stop()
  }

  private readonly onContextLost = (event: Event): void => {
    event.preventDefault() // allow the browser to restore the context
    this.stop()
  }

  private readonly onContextRestored = (): void => {
    this.start()
  }
}

/** window.devicePixelRatio, guarding against 0 / NaN from odd environments. */
function devicePixelRatio(): number {
  const dpr = window.devicePixelRatio
  return Number.isFinite(dpr) && dpr > 0 ? dpr : 1
}
