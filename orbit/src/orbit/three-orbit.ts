import { AmbientLight, Color, PerspectiveCamera, Scene } from 'three'
import { OrbitControls } from 'three/addons/controls/OrbitControls.js'
import { createEphemerisState, type EphemerisCache } from './ephemeris'
import { DebugOverlay, EARTH_ARC_HALF_SPAN_MS } from './three-debug'
import { Earth } from './three-earth'
import { Moon } from './three-moon'
import { Sun } from './three-sun'
import { StatsOverlay } from './three-stats'
import { EARTH_RADIUS_KM, ECLIPTIC_POLE, J2000_POLE } from './three-util'
import { Viewport, type ViewportOptions } from './three-viewport'

/**
 * Depth range. Everything real is drawn at true scale and position; only the Sun is
 * a proxy (see Sun). Ordering must hold for every camera position:
 *
 *   farthest real object  <  SUN_RENDER_DISTANCE  <  CAMERA_FAR
 *   (Moon apogee ≈ 406,700 km + MAX_CAMERA_DISTANCE ≈ 1.02e6 km ≈ 1.43e6 km)
 *
 * Depth precision is dominated by the near plane (d² / (near · 2²⁴)), so the far
 * plane can sit well out without affecting precision near Earth.
 */
const CAMERA_NEAR_KM = 10
const CAMERA_FAR_KM = 3_000_000
const SUN_RENDER_DISTANCE_KM = 2_000_000
/** Far enough to frame the whole lunar orbit in a 45° field of view. */
const MAX_CAMERA_DISTANCE_KM = EARTH_RADIUS_KM * 160

/** Debug paths: ± half a sidereal month (27.32 d) at 1 h steps; refetch after 1 day. */
const TRAJECTORY_HALF_SPAN_MS = (27.321661 / 2) * 86_400_000
const TRAJECTORY_STEP_S = 3600
const TRAJECTORY_REFETCH_MS = 86_400_000
const TRAJECTORY_RETRY_MS = 10_000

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
  maxDistance: MAX_CAMERA_DISTANCE_KM,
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
  /** Show the performance overlay (Stats + renderer.info) in the view's corners. */
  stats?: boolean
  /** Which pole is "up" on screen. View-only; the world frame stays EME2000. Default 'ecliptic'. */
  cameraUp?: CameraUp
}

/**
 * Screen "up" for the camera.
 *  - 'ecliptic':   ecliptic north pole. The Sun's path is horizontal and Earth shows
 *                  its 23.44° tilt, like the textbook picture.
 *  - 'equatorial': J2000 pole (EME2000 Z). Earth's spin axis is ~vertical.
 */
export type CameraUp = 'ecliptic' | 'equatorial'

export type EphemerisStatus =
  | { state: 'idle' }
  | { state: 'loading' }
  | { state: 'ready'; earthFrame: string; moonFrame: string }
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
 *   Moon     — physical sphere at its true position/orientation, lit by the Sun
 *   Sun      — angular-size-correct sphere + directional light along Sun→Earth
 *   OrbitControls — camera interaction around the Earth's centre, about `cameraUp`
 *   DebugOverlay / StatsOverlay — optional frame axes and performance readouts
 *
 * Time is pushed in with `setTime(utcMs)`; the renderer owns no clock.
 */
export class OrbitRenderer {
  readonly viewport: Viewport
  readonly scene = new Scene()
  readonly camera: PerspectiveCamera
  /** Rebuilt when the camera's up axis changes (OrbitControls caches `camera.up`). */
  controls: OrbitControls
  readonly earth: Earth
  readonly sun: Sun
  readonly moon: Moon
  readonly debugOverlay: DebugOverlay
  readonly statsOverlay: StatsOverlay

  private readonly unsubscribers: Array<() => void> = []
  private readonly ephemeris: EphemerisCache | undefined
  private readonly onEphemerisStatus: ((status: EphemerisStatus) => void) | undefined
  private readonly ephemerisState = createEphemerisState()
  private status: EphemerisStatus = { state: 'idle' }
  private timeMs = NaN
  private disposed = false
  private cameraUp: CameraUp
  private trajectoryPending = false
  private trajectoryFailedAt = -Infinity

  constructor(container: HTMLElement, options: OrbitRendererOptions) {
    this.viewport = new Viewport(container, options)
    const { renderer } = this.viewport

    if (!options.alpha) this.scene.background = new Color(options.background ?? 0x000000)

    this.camera = new PerspectiveCamera(45, 1, CAMERA_NEAR_KM, CAMERA_FAR_KM)
    this.camera.position.set(EARTH_RADIUS_KM * 3.2, EARTH_RADIUS_KM * 1.2, EARTH_RADIUS_KM * 1.2)
    this.cameraUp = options.cameraUp ?? 'ecliptic'
    this.camera.up.copy(upVector(this.cameraUp)) // must be set before OrbitControls is built
    this.camera.lookAt(0, 0, 0)
    this.controls = this.createControls()

    this.earth = new Earth({
      dayTextureUrl: joinUrl(options.textureBaseUrl, 'day3600x1800.jpg'),
      anisotropy: renderer.capabilities.getMaxAnisotropy(),
    })
    this.scene.add(this.earth.object)
    this.earth.ready.then(
      () => this.viewport.requestRender(),
      (err: unknown) => console.error('[OrbitRenderer] failed to load Earth texture', err),
    )

    this.sun = new Sun({ renderDistanceKm: SUN_RENDER_DISTANCE_KM })
    this.scene.add(this.sun.object)
    this.moon = new Moon()
    this.scene.add(this.moon.object)
    // Faint fill so the night side isn't pure black (until the night-lights shader).
    this.scene.add(new AmbientLight(0xffffff, 0.08))

    this.debugOverlay = new DebugOverlay()
    this.scene.add(this.debugOverlay.world)
    this.earth.object.add(this.debugOverlay.body) // follows Earth's live orientation
    this.debugOverlay.setVisible(options.debug ?? false)

    this.ephemeris = options.ephemeris
    this.onEphemerisStatus = options.onEphemerisStatus

    this.statsOverlay = new StatsOverlay(this.viewport, container)
    this.statsOverlay.setVisible(options.stats ?? false)

    // Damping glides happen only here: update() returns true while the camera is
    // still moving. (Input-driven changes are caught by the 'change' listener.)
    this.unsubscribers.push(this.viewport.onFrame((dt) => this.controls.update(dt)))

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

  /** Change which pole is screen-up. Keeps the camera's position and target. */
  setCameraUp(up: CameraUp): void {
    if (up === this.cameraUp) return
    this.cameraUp = up
    const target = this.controls.target.clone()
    this.controls.dispose()
    this.camera.up.copy(upVector(up))
    this.camera.lookAt(target)
    this.controls = this.createControls()
    this.controls.target.copy(target)
    this.controls.update()
    this.viewport.requestRender()
  }

  setStats(enabled: boolean): void {
    this.statsOverlay.setVisible(enabled)
  }

  setDebug(enabled: boolean): void {
    this.debugOverlay.setVisible(enabled)
    this.updateDebugPaths()
    this.viewport.requestRender()
  }

  dispose(): void {
    this.disposed = true
    this.unsubscribers.forEach((u) => u())
    this.controls.dispose()
    this.earth.dispose()
    this.sun.dispose()
    this.moon.dispose()
    this.debugOverlay.dispose()
    this.statsOverlay.dispose()
    this.viewport.dispose()
  }

  private applyEphemeris(): void {
    const s = this.ephemerisState
    this.earth.setOrientation(s.earthOrientation)
    this.sun.setPosition(s.sunPositionKm)
    this.debugOverlay.setSunPosition(s.sunPositionKm)
    this.moon.setPosition(s.moonPositionKm)
    this.moon.setOrientation(s.moonOrientation)
    this.updateDebugPaths()
    this.viewport.requestRender()
    const st = this.status
    if (st.state !== 'ready' || st.earthFrame !== s.earthFrame || st.moonFrame !== s.moonFrame) {
      this.setStatus({ state: 'ready', earthFrame: s.earthFrame, moonFrame: s.moonFrame })
    }
  }

  /** Keep the Moon orbit / Earth arc current. Only fetches while debug is shown. */
  private updateDebugPaths(): void {
    const overlay = this.debugOverlay
    const s = this.ephemerisState
    if (!overlay.world.visible || !this.ephemeris || !Number.isFinite(s.timeMs)) return

    overlay.updateEarthArc(s.timeMs, s.sunPositionKm)

    const span = overlay.trajectorySpan
    const stale =
      !span ||
      Math.abs(s.timeMs - (span.startMs + span.endMs) / 2) > TRAJECTORY_REFETCH_MS ||
      s.timeMs - EARTH_ARC_HALF_SPAN_MS < span.startMs ||
      s.timeMs + EARTH_ARC_HALF_SPAN_MS > span.endMs
    if (!stale || this.trajectoryPending) return
    if (performance.now() - this.trajectoryFailedAt < TRAJECTORY_RETRY_MS) return

    this.trajectoryPending = true
    this.ephemeris
      .fetchTrajectories(s.timeMs, TRAJECTORY_HALF_SPAN_MS, TRAJECTORY_STEP_S)
      .then(
        (t) => {
          if (this.disposed) return
          overlay.setTrajectories(t)
          overlay.updateEarthArc(this.ephemerisState.timeMs, this.ephemerisState.sunPositionKm)
          this.viewport.requestRender()
        },
        (err: unknown) => {
          this.trajectoryFailedAt = performance.now()
          console.warn('[OrbitRenderer] failed to load debug trajectories', err)
        },
      )
      .finally(() => {
        this.trajectoryPending = false
      })
  }

  private createControls(): OrbitControls {
    const controls = new OrbitControls(this.camera, this.viewport.canvas)
    Object.assign(controls, CONTROL_SETTINGS)
    // Input handlers (wheel, drag, keys) call controls.update() synchronously and emit
    // 'change'. That update also records the "last position", so the frame loop's
    // update() returns false for it — wheel zoom in particular is undamped and would
    // never be drawn without this listener. A disposed instance no longer receives
    // input, so its listener simply goes quiet when the controls are rebuilt.
    controls.addEventListener('change', () => this.viewport.requestRender())
    return controls
  }

  private setStatus(status: EphemerisStatus): void {
    this.status = status
    this.onEphemerisStatus?.(status)
  }
}

function upVector(up: CameraUp) {
  return up === 'ecliptic' ? ECLIPTIC_POLE : J2000_POLE
}

function joinUrl(base: string, path: string): string {
  return base.endsWith('/') ? base + path : `${base}/${path}`
}
