import { AmbientLight, PerspectiveCamera, Vector3 } from 'three'
import { OrbitControls } from 'three/addons/controls/OrbitControls.js'
import type { EphemerisCache, EphemerisState } from './ephemeris'
import { EphemerisFollower, type EphemerisStatus, type TimeSource } from './ephemeris-follower'
import { propagateKepler } from './orbit-math'
import type { SatelliteTrack } from './satellite-track'
import { DebugOverlay, EARTH_ARC_HALF_SPAN_MS } from './debug-overlay'
import { Earth } from './earth'
import { Moon } from './moon'
import { Satellite } from './satellite'
import { Sun } from './sun'
import { SceneView, type SceneViewOptions } from '../core/scene-view'
import { EARTH_RADIUS_KM, ECLIPTIC_POLE, J2000_POLE } from './frames'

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

// Optional fields accept an explicit `undefined` (exactOptionalPropertyTypes) so
// hosts can forward their own optional props without spreading conditionally.
export interface GlobeViewOptions extends SceneViewOptions {
  /** Base URL for texture assets, e.g. `${import.meta.env.BASE_URL}textures/`. */
  textureBaseUrl: string
  /** Ephemeris data; may be shared between renderers. Without it Earth stays unrotated. */
  ephemeris?: EphemerisCache | undefined
  /** Called when ephemeris availability for the current time changes. */
  onEphemerisStatus?: ((status: EphemerisStatus) => void) | undefined
  /** Show the frame-debug overlay (axes, equator/ecliptic, Sun line). */
  debug?: boolean | undefined
  /**
   * Clock polled every animation frame for sub-second, smooth motion (e.g. the app's
   * SimClock). Without one, time only changes via `setTime`.
   */
  timeSource?: TimeSource | undefined
  /** Which pole is "up" on screen. View-only; the world frame stays EME2000. Default 'ecliptic'. */
  cameraUp?: CameraUp | undefined
}

/**
 * Screen "up" for the camera.
 *  - 'ecliptic':   ecliptic north pole. The Sun's path is horizontal and Earth shows
 *                  its 23.44° tilt, like the textbook picture.
 *  - 'equatorial': J2000 pole (EME2000 Z). Earth's spin axis is ~vertical.
 */
export type CameraUp = 'ecliptic' | 'equatorial'

export type { EphemerisStatus, TimeSource }

/**
 * A spacecraft to draw. The track (OEM states, loaded on demand) may be shared by
 * several views so each chunk is fetched once.
 */
export interface SatelliteSpec {
  track: SatelliteTrack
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

/**
 * 3D globe scene: Earth, Moon, Sun and OEM spacecraft over time. Give it a sized
 * container element; call `dispose()` when done (see SceneView).
 *
 * World frame: EME2000, Earth-centred, km, Z-up (see ephemeris.ts). OEM states in
 * EME2000 can be added to `scene` directly.
 *
 * Composition:
 *   SceneView — viewport (renderer, sizing, on-demand loop), stats, lifecycle
 *   Earth    — globe in its body-fixed frame, oriented by the ephemeris
 *   Moon     — physical sphere at its true position/orientation, lit by the Sun
 *   Sun      — angular-size-correct sphere + directional light along Sun→Earth
 *   OrbitControls — camera interaction around the Earth's centre, about `cameraUp`
 *   DebugOverlay — optional frame axes, ecliptic, Moon orbit, Earth orbit arc
 *
 * Time comes from `setTime(utcMs)` or a polled `timeSource`; the view owns no clock.
 */
export class GlobeView extends SceneView<PerspectiveCamera> {
  /** Rebuilt when the camera's up axis changes (OrbitControls caches `camera.up`). */
  controls: OrbitControls
  private unbindControls: () => void
  readonly earth: Earth
  readonly sun: Sun
  readonly moon: Moon
  private readonly satellites = new Map<string, SatelliteEntry>()
  private timeSource: TimeSource | null = null
  readonly debugOverlay: DebugOverlay

  private readonly ephemeris: EphemerisCache | undefined
  private readonly follower: EphemerisFollower | null
  private timeMs = NaN
  private cameraUp: CameraUp
  private trajectoryPending = false
  private trajectoryFailedAt = -Infinity

  constructor(container: HTMLElement, options: GlobeViewOptions) {
    super(container, new PerspectiveCamera(45, 1, CAMERA_NEAR_KM, CAMERA_FAR_KM), options)
    const { renderer } = this.viewport

    this.camera.position.set(EARTH_RADIUS_KM * 3.2, EARTH_RADIUS_KM * 1.2, EARTH_RADIUS_KM * 1.2)
    this.cameraUp = options.cameraUp ?? 'ecliptic'
    this.camera.up.copy(upVector(this.cameraUp)) // must be set before OrbitControls is built
    this.camera.lookAt(0, 0, 0)
    this.controls = this.createControls()
    this.unbindControls = this.bindControls(this.controls)

    this.earth = new Earth({
      dayTextureUrl: joinUrl(options.textureBaseUrl, 'day3600x1800.jpg'),
      nightTextureUrl: joinUrl(options.textureBaseUrl, 'night3600x1800.jpg'),
      anisotropy: renderer.capabilities.getMaxAnisotropy(),
    })
    this.scene.add(this.earth.object)
    this.earth.ready.then(
      () => this.viewport.requestRender(),
      (err: unknown) => console.error('[GlobeView] failed to load Earth textures', err),
    )

    this.sun = new Sun({ renderDistanceKm: SUN_RENDER_DISTANCE_KM })
    this.scene.add(this.sun.object)
    this.moon = new Moon()
    this.scene.add(this.moon.object)
    // Faint fill for the Moon's night side (Earth shades itself; see Earth).
    this.scene.add(new AmbientLight(0xffffff, 0.08))

    this.debugOverlay = new DebugOverlay()
    this.scene.add(this.debugOverlay.world)
    this.earth.object.add(this.debugOverlay.body) // follows Earth's live orientation
    this.debugOverlay.setVisible(options.debug ?? false)

    this.ephemeris = options.ephemeris
    this.follower = options.ephemeris
      ? new EphemerisFollower(
          options.ephemeris,
          (s) => this.applyEphemeris(s),
          options.onEphemerisStatus,
        )
      : null

    // Components own GPU resources outside the scene graph's reach (shared
    // textures, debug body group parented to Earth), so dispose them explicitly.
    this.onDispose(() => {
      this.follower?.dispose()
      this.earth.dispose()
      this.sun.dispose()
      this.moon.dispose()
      this.satellites.forEach((s) => s.view.dispose())
      this.satellites.clear()
      this.debugOverlay.dispose()
    })

    // Poll the time source each frame. A paused clock returns the same time, so
    // nothing changes and nothing is redrawn; while playing, motion is smooth
    // (satellites interpolate between API samples on the frontend).
    this.timeSource = options.timeSource ?? null
    this.onDispose(
      this.viewport.onFrame(() => {
        const t = this.timeSource?.now()
        if (t !== undefined && t !== this.timeMs) this.setTime(t)
        return false // setTime requests a render itself when something changed
      }),
    )
  }

  /**
   * Set the displayed time (UTC Unix ms). Applies immediately when the ephemeris
   * for that time is loaded, otherwise as soon as it arrives (latest call wins).
   */
  setTime(timeMs: number): void {
    this.timeMs = timeMs
    this.updateSatellites()
    if (!this.disposed) this.follower?.setTime(timeMs)
  }

  /** Poll `source` every frame for the current time (null to stop). */
  setTimeSource(source: TimeSource | null): void {
    this.timeSource = source
    if (source) this.setTime(source.now())
  }

  /**
   * Set the spacecraft to draw (diffed by OEM key; a new track or colour rebuilds
   * that satellite).
   */
  setSatellites(specs: readonly SatelliteSpec[]): void {
    const wanted = new Map(specs.map((s) => [s.track.key, s]))

    for (const [key, entry] of this.satellites) {
      const spec = wanted.get(key)
      if (spec?.track !== entry.track || entry.view.color !== String(spec.color)) {
        entry.view.dispose()
        this.satellites.delete(key)
      }
    }
    for (const [key, spec] of wanted) {
      if (this.satellites.has(key)) continue
      const view = new Satellite(key, { color: spec.color })
      this.scene.add(view.object)
      this.satellites.set(key, {
        track: spec.track,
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
    this.unbindControls() // also disposes the old controls
    this.camera.up.copy(upVector(up))
    this.camera.lookAt(target)
    this.controls = this.createControls()
    this.unbindControls = this.bindControls(this.controls)
    this.controls.target.copy(target)
    this.controls.update()
    this.viewport.requestRender()
  }

  setDebug(enabled: boolean): void {
    this.debugOverlay.setVisible(enabled)
    this.updateDebugPaths()
    this.viewport.requestRender()
  }

  private applyEphemeris(s: EphemerisState): void {
    this.earth.setOrientation(s.earthOrientation)
    this.earth.setSunDirection(s.sunPositionKm)
    this.sun.setPosition(s.sunPositionKm)
    this.debugOverlay.setSunPosition(s.sunPositionKm)
    this.moon.setPosition(s.moonPositionKm)
    this.moon.setOrientation(s.moonOrientation)
    this.updateDebugPaths()
    this.viewport.requestRender()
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
          console.warn(`[GlobeView] failed to load states for OEM ${track.key}`, err)
        },
      )
  }

  /** Keep the Moon orbit / Earth arc current. Only fetches while debug is shown. */
  private updateDebugPaths(): void {
    const overlay = this.debugOverlay
    if (!overlay.world.visible || !this.ephemeris || this.follower?.ready !== true) return
    const s = this.follower.state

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
          overlay.updateEarthArc(s.timeMs, s.sunPositionKm)
          this.viewport.requestRender()
        },
        (err: unknown) => {
          this.trajectoryFailedAt = performance.now()
          console.warn('[GlobeView] failed to load debug trajectories', err)
        },
      )
      .finally(() => {
        this.trajectoryPending = false
      })
  }

  private createControls(): OrbitControls {
    const controls = new OrbitControls(this.camera, this.viewport.canvas)
    Object.assign(controls, CONTROL_SETTINGS)
    return controls
  }
}

const _satPos = new Vector3()
const _satVel = new Vector3()
const _estPos = new Vector3()

/** Half the orbital period at `t` (capped), or a default when unknown. */
function pathHalfSpanMs(track: SatelliteTrack, t: number): number {
  return Math.min((track.periodMs(t) ?? 2 * DEFAULT_PATH_HALF_SPAN_MS) / 2, MAX_PATH_HALF_SPAN_MS)
}

function upVector(up: CameraUp): Readonly<Vector3> {
  return up === 'ecliptic' ? ECLIPTIC_POLE : J2000_POLE
}

function joinUrl(base: string, path: string): string {
  return base.endsWith('/') ? base + path : `${base}/${path}`
}
