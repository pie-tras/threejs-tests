import { AmbientLight, Color, PerspectiveCamera, Scene } from 'three'
import { OrbitControls } from 'three/addons/controls/OrbitControls.js'
import { createEphemerisState, type EphemerisCache } from './ephemeris'
import { DebugOverlay } from './three-debug'
import { Earth } from './three-earth'
import { Sun } from './three-sun'
import { EARTH_RADIUS_KM } from './three-util'
import { Viewport, type ViewportOptions } from './three-viewport'

/**
 * Camera interaction tuning, kept in one place.
 *  - dampingFactor: fraction of remaining motion applied per frame. Higher = stops
 *    sooner (snappier); 0.05 is three's default "floaty" feel.
 *  - zoomSpeed: OrbitControls zoom isn't damped, so this sets how far each wheel
 *    notch / pinch moves. 1.0 = 5% of distance per notch.
 */
const CONTROL_SETTINGS = {
  enableDamping: true,
  dampingFactor: 0.2,
  rotateSpeed: 0.9,
  zoomSpeed: 1.6,
  enablePan: false,
  minDistance: EARTH_RADIUS_KM * 1.1,
  maxDistance: EARTH_RADIUS_KM * 60,
} satisfies Partial<OrbitControls>

export interface OrbitRendererOptions extends ViewportOptions {
  /** Base URL for texture assets, e.g. `${import.meta.env.BASE_URL}textures/`. */
  textureBaseUrl: string
  background?: number
  /** Ephemeris data; may be shared between renderers. Without it Earth stays unrotated. */
  ephemeris?: EphemerisCache
  /** Called when ephemeris availability for the current time changes. */
  onEphemerisStatus?: (status: EphemerisStatus) => void
  /** Show the frame-debug overlay (axes, equator/ecliptic, Sun line). */
  debug?: boolean
}

export type EphemerisStatus =
  | { state: 'idle' }
  | { state: 'loading' }
  | { state: 'ready'; earthFrame: string }
  | { state: 'error'; message: string }

/**
 * Framework-agnostic entry point: give it a sized container element, call
 * `dispose()` when done. Hosts (Vue, React, plain DOM) wrap only this class.
 *
 * World frame: EME2000, Earth-centred, km, Z-up (see ephemeris.ts). OEM states in
 * EME2000 can be added to `scene` directly.
 *
 * Composition:
 *   Viewport — renderer, canvas sizing, on-demand render loop
 *   Earth    — globe in its body-fixed frame, oriented by the ephemeris
 *   Sun      — angular-size-correct sphere + directional light along Sun→Earth
 *   OrbitControls — camera interaction around the Earth's centre
 *
 * Time is pushed in with `setTime(utcMs)`; the renderer owns no clock.
 */
export class OrbitRenderer {
  readonly viewport: Viewport
  readonly scene = new Scene()
  readonly camera: PerspectiveCamera
  readonly controls: OrbitControls
  readonly earth: Earth
  readonly sun: Sun
  readonly debugOverlay: DebugOverlay

  private readonly unsubscribers: Array<() => void> = []
  private readonly ephemeris: EphemerisCache | undefined
  private readonly onEphemerisStatus: ((status: EphemerisStatus) => void) | undefined
  private readonly ephemerisState = createEphemerisState()
  private status: EphemerisStatus = { state: 'idle' }
  private timeMs = NaN
  private disposed = false

  constructor(container: HTMLElement, options: OrbitRendererOptions) {
    this.viewport = new Viewport(container, options)
    const { renderer } = this.viewport

    if (!options.alpha) this.scene.background = new Color(options.background ?? 0x000000)

    // Distances are km. Far must exceed the Sun's render distance (1e6 km, see Sun).
    this.camera = new PerspectiveCamera(45, 1, 10, 2_000_000)
    this.camera.up.set(0, 0, 1) // Z-up world; must be set before OrbitControls is built
    this.camera.position.set(EARTH_RADIUS_KM * 3.2, EARTH_RADIUS_KM * 1.2, EARTH_RADIUS_KM * 1.2)
    this.camera.lookAt(0, 0, 0)

    this.controls = new OrbitControls(this.camera, renderer.domElement)
    Object.assign(this.controls, CONTROL_SETTINGS)

    this.earth = new Earth({
      dayTextureUrl: joinUrl(options.textureBaseUrl, 'day3600x1800.jpg'),
      anisotropy: renderer.capabilities.getMaxAnisotropy(),
    })
    this.scene.add(this.earth.object)
    this.earth.ready.then(
      () => this.viewport.requestRender(),
      (err: unknown) => console.error('[OrbitRenderer] failed to load Earth texture', err),
    )

    this.sun = new Sun()
    this.scene.add(this.sun.object)
    // Faint fill so the night side isn't pure black (until the night-lights shader).
    this.scene.add(new AmbientLight(0xffffff, 0.08))

    this.debugOverlay = new DebugOverlay()
    this.scene.add(this.debugOverlay.world)
    this.earth.object.add(this.debugOverlay.body) // follows Earth's live orientation
    this.debugOverlay.setVisible(options.debug ?? false)

    this.ephemeris = options.ephemeris
    this.onEphemerisStatus = options.onEphemerisStatus

    // Two paths are needed to catch every camera change:
    //  - Input handlers (wheel, drag, keys) call controls.update() synchronously and
    //    emit 'change'. That update also records the "last position", so the frame
    //    loop's update() below would return false for it — wheel zoom in particular
    //    is undamped and would never be drawn without this listener.
    //  - Damping glides happen only in the frame loop's update(), which returns true
    //    while the camera is still moving.
    const onControlsChange = () => this.viewport.requestRender()
    this.controls.addEventListener('change', onControlsChange)
    this.unsubscribers.push(
      () => this.controls.removeEventListener('change', onControlsChange),
      this.viewport.onFrame((dt) => this.controls.update(dt)),
    )

    this.viewport.setView(this.scene, this.camera)
  }

  /**
   * Set the displayed time (UTC Unix ms). Applies immediately when the ephemeris
   * for that time is loaded, otherwise as soon as it arrives (latest call wins).
   */
  setTime(timeMs: number): void {
    this.timeMs = timeMs
    const eph = this.ephemeris
    if (!eph || this.disposed) return

    if (eph.evaluate(timeMs, this.ephemerisState)) {
      this.applyEphemeris()
      eph.load(timeMs).catch(() => {}) // already loaded; just triggers prefetch
      return
    }

    if (this.status.state !== 'error') this.setStatus({ state: 'loading' })
    eph.load(timeMs).then(
      () => {
        if (this.disposed) return
        if (eph.evaluate(this.timeMs, this.ephemerisState)) this.applyEphemeris()
        else if (this.timeMs !== timeMs) this.setTime(this.timeMs) // moved on meanwhile
      },
      (err: unknown) => {
        if (this.disposed || this.timeMs !== timeMs) return
        this.setStatus({
          state: 'error',
          message: err instanceof Error ? err.message : String(err),
        })
      },
    )
  }

  setDebug(enabled: boolean): void {
    this.debugOverlay.setVisible(enabled)
    this.viewport.requestRender()
  }

  dispose(): void {
    this.disposed = true
    this.unsubscribers.forEach((u) => u())
    this.controls.dispose()
    this.earth.dispose()
    this.sun.dispose()
    this.debugOverlay.dispose()
    this.viewport.dispose()
  }

  private applyEphemeris(): void {
    const s = this.ephemerisState
    this.earth.setOrientation(s.earthOrientation)
    this.sun.setPosition(s.sunPositionKm)
    this.debugOverlay.setSunPosition(s.sunPositionKm)
    this.viewport.requestRender()
    const st = this.status
    if (st.state !== 'ready' || st.earthFrame !== s.earthFrame) {
      this.setStatus({ state: 'ready', earthFrame: s.earthFrame })
    }
  }

  private setStatus(status: EphemerisStatus): void {
    this.status = status
    this.onEphemerisStatus?.(status)
  }
}

function joinUrl(base: string, path: string): string {
  return base.endsWith('/') ? base + path : `${base}/${path}`
}
