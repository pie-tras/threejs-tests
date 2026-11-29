import { AmbientLight, Color, PerspectiveCamera, Scene, Vector3 } from 'three'
import { OrbitControls } from 'three/addons/controls/OrbitControls.js'
import { createEphemerisState, type EphemerisCache } from './ephemeris'
import type { OemClient, OemSummary } from './oem-client'
import { propagateKepler } from './orbit-math'
import { SatelliteTrack } from './satellite-track'
import { DebugOverlay, EARTH_ARC_HALF_SPAN_MS } from './three-debug'
import { Earth } from './three-earth'
import { Moon } from './three-moon'
import { Satellite } from './three-satellite'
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
  /** OEM API client; required for `setSatellites`. */
  oemClient?: OemClient
  /**
   * Clock polled every animation frame for sub-second, smooth motion (e.g. the app's
   * SimClock). Without one, time only changes via `setTime`.
   */
  timeSource?: TimeSource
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

/** Anything that can report the current simulation time (UTC Unix ms). */
export interface TimeSource {
  now(): number
}

/** A spacecraft to draw from an uploaded OEM. */
export interface SatelliteSpec {
  summary: OemSummary
  color: number | string
}

/** Path half-span when the period can't be estimated (unbound / not yet loaded). */
const DEFAULT_PATH_HALF_SPAN_MS = 50 * 60_000
/** Cap for high orbits (GEO's period is ~24 h). */
const MAX_PATH_HALF_SPAN_MS = 12 * 3_600_000

interface SatelliteEntry {
  track: SatelliteTrack
  view: Satellite
  /** A load is in flight; when it lands the satellite is re-placed at the latest time. */
  pendingLoad: boolean
  /** Sim times the data path / osculating orbit were last built for (NaN = never). */
  pathAt: number
  orbitAt: number
}

/** Path and osculating orbit are rebuilt at most this often (sim time); the marker every frame. */
const SAT_GEOMETRY_REFRESH_MS = 1000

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
  private readonly satellites = new Map<string, SatelliteEntry>()
  private readonly oemClient: OemClient | undefined
  private timeSource: TimeSource | null = null
  /** Last whole second the ephemeris prefetch check ran for. */
  private prefetchSecond = NaN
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

    this.oemClient = options.oemClient

    this.statsOverlay = new StatsOverlay(this.viewport, container)
    this.statsOverlay.setVisible(options.stats ?? false)

    // Damping glides happen only here: update() returns true while the camera is
    // still moving. (Input-driven changes are caught by the 'change' listener.)
    this.unsubscribers.push(this.viewport.onFrame((dt) => this.controls.update(dt)))

    // Poll the time source each frame. A paused clock returns the same time, so
    // nothing changes and nothing is redrawn; while playing, motion is smooth
    // (satellites interpolate between API samples on the frontend).
    this.timeSource = options.timeSource ?? null
    this.unsubscribers.push(
      this.viewport.onFrame(() => {
        const t = this.timeSource?.now()
        if (t !== undefined && t !== this.timeMs) this.setTime(t)
      }),
    )

    this.viewport.setView(this.scene, this.camera)
  }

  /**
   * Set the displayed time (UTC Unix ms). Applies immediately when the ephemeris
   * for that time is loaded, otherwise as soon as it arrives (latest call wins).
   */
  setTime(timeMs: number): void {
    this.timeMs = timeMs
    this.updateSatellites()
    const eph = this.ephemeris
    if (!eph || this.disposed) return

    if (eph.evaluate(timeMs, this.ephemerisState)) {
      this.applyEphemeris()
      // Already loaded; this only triggers next-chunk prefetch, so once per second
      // is plenty even when called every frame.
      const second = Math.floor(timeMs / 1000)
      if (second !== this.prefetchSecond) {
        this.prefetchSecond = second
        eph.load(timeMs).catch(() => {})
      }
      return
    }

    if (this.status.state !== 'error' && this.status.state !== 'loading') {
      this.setStatus({ state: 'loading' })
    }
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

  /** Poll `source` every frame for the current time (null to stop). */
  setTimeSource(source: TimeSource | null): void {
    this.timeSource = source
    if (source) this.setTime(source.now())
  }

  /**
   * Set the spacecraft to draw (diffed by OEM key; a changed coverage or colour
   * rebuilds that satellite).
   */
  setSatellites(specs: readonly SatelliteSpec[]): void {
    const client = this.oemClient
    if (!client) throw new Error('OrbitRenderer: setSatellites needs the oemClient option')
    const wanted = new Map(specs.map((s) => [s.summary.key, s]))

    for (const [key, entry] of this.satellites) {
      const spec = wanted.get(key)
      if (!spec || !sameSpec(entry, spec)) {
        entry.view.dispose()
        this.satellites.delete(key)
      }
    }
    for (const [key, spec] of wanted) {
      if (this.satellites.has(key)) continue
      const view = new Satellite(key, { color: spec.color })
      this.scene.add(view.object)
      this.satellites.set(key, {
        track: new SatelliteTrack(spec.summary, client),
        view,
        pendingLoad: false,
        pathAt: NaN,
        orbitAt: NaN,
      })
    }
    this.updateSatellites()
    this.viewport.requestRender()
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
    this.satellites.forEach((s) => s.view.dispose())
    this.satellites.clear()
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

  /** Place every satellite at the current time, loading states as needed. */
  private updateSatellites(): void {
    const t = this.timeMs
    if (!Number.isFinite(t)) return
    for (const entry of this.satellites.values()) this.updateSatellite(entry, t)
  }

  private updateSatellite(entry: SatelliteEntry, t: number): void {
    const { track, view } = entry
    // Outside coverage everything hangs off the nearest data state (start or end of
    // the OEM): the data path and osculating orbit around it, and an *estimated*
    // marker extrapolated along that two-body orbit to the current time (forward
    // past the end, backward before the start).
    const inCoverage = track.covers(t)
    const tRef = track.clampTime(t)

    if (track.evaluate(tRef, _satPos, _satVel)) {
      if (inCoverage) {
        view.setMarker(_satPos, 'data')
      } else if (propagateKepler(_satPos, _satVel, (t - tRef) / 1000, _estPos)) {
        view.setMarker(_estPos, 'estimated')
      } else {
        view.hide() // unbound orbit: nothing sensible to extrapolate
      }

      if (!(Math.abs(tRef - entry.orbitAt) < SAT_GEOMETRY_REFRESH_MS)) {
        view.setOrbitFromState(_satPos, _satVel)
        entry.orbitAt = tRef
      }

      let pathReady = Math.abs(tRef - entry.pathAt) < SAT_GEOMETRY_REFRESH_MS
      if (!pathReady) {
        // ± half an orbit around the reference time: one revolution centred on it.
        const half = pathHalfSpanMs(track, tRef)
        const path = track.path(tRef - half, tRef + half, tRef)
        if (path) {
          view.setPath(path)
          entry.pathAt = tRef
          pathReady = true
        }
      }
      this.viewport.requestRender()
      if (pathReady) return
    }

    if (entry.pendingLoad || this.disposed) return
    entry.pendingLoad = true
    // Load the reference chunk first (to learn the period), then the path window.
    track
      .load(tRef, tRef)
      .then(() => {
        const ref = track.clampTime(this.timeMs)
        const half = pathHalfSpanMs(track, ref)
        return track.load(ref - half, ref + half)
      })
      .then(
        () => {
          entry.pendingLoad = false
          if (!this.disposed && this.satellites.get(track.key) === entry) {
            this.updateSatellite(entry, this.timeMs)
          }
        },
        (err: unknown) => {
          entry.pendingLoad = false
          console.warn(`[OrbitRenderer] failed to load states for OEM ${track.key}`, err)
        },
      )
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

const _satPos = new Vector3()
const _satVel = new Vector3()
const _estPos = new Vector3()

/** Half the orbital period at `t` (capped), or a default when unknown. */
function pathHalfSpanMs(track: SatelliteTrack, t: number): number {
  return Math.min((track.periodMs(t) ?? 2 * DEFAULT_PATH_HALF_SPAN_MS) / 2, MAX_PATH_HALF_SPAN_MS)
}

function sameSpec(entry: SatelliteEntry, spec: SatelliteSpec): boolean {
  const a = entry.track.summary
  const b = spec.summary
  return (
    a.startMs === b.startMs &&
    a.endMs === b.endMs &&
    a.stateCount === b.stateCount &&
    entry.view.color === String(spec.color)
  )
}

function upVector(up: CameraUp) {
  return up === 'ecliptic' ? ECLIPTIC_POLE : J2000_POLE
}

function joinUrl(base: string, path: string): string {
  return base.endsWith('/') ? base + path : `${base}/${path}`
}
