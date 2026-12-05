import { AmbientLight, PerspectiveCamera, Vector3 } from 'three'
import { OrbitControls } from 'three/addons/controls/OrbitControls.js'
import type { EphemerisCache, EphemerisState } from './ephemeris'
import { EphemerisFollower, type EphemerisStatus, type TimeSource } from './ephemeris-follower'
import { propagateKepler } from './orbit-math'
import { stateAt } from './orbit-state'
import type { SatelliteTrack } from './satellite-track'
import { DebugOverlay, EARTH_ARC_HALF_SPAN_MS } from './debug-overlay'
import { Earth } from './earth'
import { Moon, MOON_RADIUS_KM } from './moon'
import { Satellite } from './satellite'
import { Sun, SUN_RADIUS_KM } from './sun'
import { SceneView, type SceneViewOptions } from '../core/scene-view'
import { HdrPipeline, LAYER, type HdrSettings } from '../core/hdr-pipeline'
import { DATA, joinUrl, Ktx2TextureLoader } from '../core/ktx2'
import { setLayerDeep } from '../core/util'
import { StarField } from './starfield'
import { AutoExposure } from './auto-exposure'
import { AtmosphereShell, createTransmittanceLut, renderTransmittanceLut } from './atmosphere'
import { sphereOccluder } from '../core/label-layer'
import { geodeticToEcef, moonPhase } from './geo'
import { LABEL_IDS, type GroundStation } from './labels'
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
  /**
   * Base URL of the static assets (`textures/*.ktx2`, `basis/` transcoder), e.g.
   * `import.meta.env.BASE_URL`, or `__BASE_URL__ + '/'` in a COSMOS tool.
   */
  assetBaseUrl: string
  /** Initial rendering settings (exposure, bloom, tone curve, atmosphere). */
  graphics?: Partial<GraphicsSettings> | undefined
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
  /** Lunar phase (0 new … 0.5 full … 1), whenever the ephemeris is applied. */
  onMoonPhase?: ((phase: number) => void) | undefined
}

/**
 * Screen "up" for the camera.
 *  - 'ecliptic':   ecliptic north pole. The Sun's path is horizontal and Earth shows
 *                  its 23.44° tilt, like the textbook picture.
 *  - 'equatorial': J2000 pole (EME2000 Z). Earth's spin axis is ~vertical.
 */
export type CameraUp = 'ecliptic' | 'equatorial'

/**
 * Rendering settings: the HDR pipeline's plus the atmosphere on / off and
 * auto-exposure. With auto-exposure on, `exposureEv` is a compensation added to
 * the metered exposure; off, it is the exposure.
 */
export interface GraphicsSettings extends HdrSettings {
  atmosphere: boolean
  autoExposure: boolean
}

/** See GlobeView.setCameraMode. */
export type CameraMode = 'earth' | 'focus' | 'track'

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
 * Star map radiance scale against the rest of the HDR scene (sunlit surface ~ 1).
 * Below black at 0 EV (sunlit Earth exposed), clear once auto-exposure opens up
 * for the night side or deep space (see AutoExposure).
 */
const STAR_INTENSITY = 0.03

/** Camera distance from the spacecraft when following starts (if farther). */
const FOLLOW_DISTANCE_KM = 2500
/** Closest zoom while following (the craft is a point; closer shows nothing new). */
const FOLLOW_MIN_DISTANCE_KM = 50
/** On unfollow the camera backs out to at least this distance (whole globe in view). */
const UNFOLLOW_DISTANCE_KM = EARTH_RADIUS_KM * 3.5
/** 'track': the Earth's disk spans this fraction of the narrower half field of view. */
const TRACK_DISK_FILL = 0.8
/** 'track': default minimum camera height above the craft (for high orbits). */
const TRACK_MIN_ABOVE_KM = EARTH_RADIUS_KM * 0.5
/** 'track': closest the zoom brings the camera to the craft. */
const TRACK_CLOSEST_ABOVE_KM = 100
/** 'track': zoom-out limit (× the default height above the craft) and change per wheel notch. */
const TRACK_ZOOM_MAX = 6
const TRACK_ZOOM_STEP = 1.12
/** While following, the camera is kept at least this far above the surface. */
const FOLLOW_MIN_ALTITUDE_KM = 30
/**
 * The Sun label sits along the camera→Sun direction this far from the camera:
 * beyond everything else (so occlusion by Earth is tested on the real line of
 * sight) and inside the far plane (so it projects).
 */
const SUN_LABEL_DISTANCE_KM = 1_000_000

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
  readonly hdr: HdrPipeline
  readonly stars = new StarField()
  readonly atmosphere: AtmosphereShell
  readonly autoExposure = new AutoExposure()
  private autoExposureOn: boolean
  /** Auto-exposure still easing towards its target: keep rendering. */
  private adapting = false
  private readonly ktx2: Ktx2TextureLoader

  private readonly ephemeris: EphemerisCache | undefined
  private readonly follower: EphemerisFollower | null
  private timeMs = NaN
  private cameraUp: CameraUp
  private trajectoryPending = false
  private trajectoryFailedAt = -Infinity
  private cameraMode: CameraMode = 'earth'
  /** Spacecraft (OEM key) the camera focuses on / tracks; null in 'earth' mode. */
  private cameraKey: string | null = null
  /** Where the focused craft was last placed (the camera moves by the delta). */
  private readonly followLast = new Vector3()
  private followHasLast = false
  private stationIds: string[] = []
  /** 'track' mode zoom, × the default (full-disk) camera height above the craft. */
  private trackZoom = 1
  private readonly onMoonPhase: ((phase: number) => void) | undefined

  constructor(container: HTMLElement, options: GlobeViewOptions) {
    super(container, new PerspectiveCamera(45, 1, CAMERA_NEAR_KM, CAMERA_FAR_KM), options)
    const { renderer } = this.viewport

    this.camera.position.set(EARTH_RADIUS_KM * 3.2, EARTH_RADIUS_KM * 1.2, EARTH_RADIUS_KM * 1.2)
    this.cameraUp = options.cameraUp ?? 'ecliptic'
    this.camera.up.copy(upVector(this.cameraUp)) // must be set before OrbitControls is built
    this.camera.lookAt(0, 0, 0)
    this.controls = this.createControls()
    this.unbindControls = this.bindControls(this.controls)

    // OrbitControls input is off in 'track' mode; the wheel zooms along the line.
    const onWheel = (e: WheelEvent): void => {
      if (this.cameraMode !== 'track') return
      e.preventDefault()
      const notches = e.deltaY / (e.deltaMode === WheelEvent.DOM_DELTA_PIXEL ? 100 : 3)
      this.trackZoom = Math.min(
        Math.max(this.trackZoom * TRACK_ZOOM_STEP ** notches, 0), // floor: placeTrackingCamera
        TRACK_ZOOM_MAX,
      )
      if (this.placeTrackingCamera()) this.viewport.requestRender()
    }
    this.viewport.canvas.addEventListener('wheel', onWheel, { passive: false })
    this.onDispose(() => this.viewport.canvas.removeEventListener('wheel', onWheel))

    // HDR rendering: scene radiance -> bloom -> exposure / tone curve, with orbit
    // lines and markers drawn afterwards in their exact colours (LAYER.OVERLAY).
    this.hdr = new HdrPipeline(options.graphics)
    this.hdr.setSize(this.viewport.size.pixelWidth, this.viewport.size.pixelHeight)
    this.viewport.setRenderFunction(this.hdr.render)
    this.onDispose(this.viewport.onResize((s) => this.hdr.setSize(s.pixelWidth, s.pixelHeight)))
    this.onDispose(() => {
      this.viewport.setRenderFunction(null)
      this.hdr.dispose()
    })
    // Meter just before each render, with the camera where it will be drawn from.
    this.autoExposureOn = options.graphics?.autoExposure ?? true
    this.onDispose(this.viewport.onRender(() => this.updateExposure(), null))

    this.ktx2 = new Ktx2TextureLoader(renderer, joinUrl(options.assetBaseUrl, 'basis/'))
    this.onDispose(() => this.ktx2.dispose())
    const textures = joinUrl(options.assetBaseUrl, 'textures/')

    this.stars.setIntensity(STAR_INTENSITY)
    this.scene.add(this.stars.mesh)
    this.ktx2.load(joinUrl(textures, 'stars.ktx2'), { colorSpace: DATA }).then(
      (t) => {
        if (this.disposed) {
          t.dispose()
          return
        }
        this.stars.setTexture(t)
        this.viewport.requestRender()
      },
      (err: unknown) => console.error('[GlobeView] failed to load the star map', err),
    )
    this.onDispose(() => this.stars.dispose())

    // Atmosphere transmittance, precomputed once (shared by Earth and the sky shell).
    const lut = createTransmittanceLut(renderer)
    const refillLut = (): void => renderTransmittanceLut(renderer, lut)
    this.viewport.canvas.addEventListener('webglcontextrestored', refillLut)
    this.onDispose(() => {
      this.viewport.canvas.removeEventListener('webglcontextrestored', refillLut)
      lut.dispose()
    })

    this.earth = new Earth({
      loader: this.ktx2,
      transmittance: lut.texture,
      dayTextureUrl: joinUrl(textures, 'earth-day.ktx2'),
      nightTextureUrl: joinUrl(textures, 'earth-night.ktx2'),
      waterTextureUrl: joinUrl(textures, 'earth-water.ktx2'),
      normalTextureUrl: joinUrl(textures, 'earth-normal.ktx2'),
      anisotropy: renderer.capabilities.getMaxAnisotropy(),
    })
    this.scene.add(this.earth.object)
    this.earth.ready.then(
      () => this.viewport.requestRender(),
      (err: unknown) => console.error('[GlobeView] failed to load Earth textures', err),
    )

    // Sky / limb glow; shares the Earth's Sun direction vector.
    this.atmosphere = new AtmosphereShell(this.earth.sunDirection, lut.texture)
    this.scene.add(this.atmosphere.mesh)
    this.onDispose(() => this.atmosphere.dispose())
    if (options.graphics?.atmosphere === false) this.setAtmosphere(false)

    this.sun = new Sun({ renderDistanceKm: SUN_RENDER_DISTANCE_KM })
    this.scene.add(this.sun.object)
    this.moon = new Moon()
    this.scene.add(this.moon.object)
    // Faint fill for the Moon's night side (Earth shades itself; see Earth).
    this.scene.add(new AmbientLight(0xffffff, 0.08))

    this.debugOverlay = new DebugOverlay()
    this.scene.add(this.debugOverlay.world)
    this.earth.object.add(this.debugOverlay.body) // follows Earth's live orientation
    setLayerDeep(this.debugOverlay.world, LAYER.OVERLAY)
    setLayerDeep(this.debugOverlay.body, LAYER.OVERLAY)
    this.debugOverlay.setVisible(options.debug ?? false)

    // Labels show only with a direct line of sight (a hair inside the globe, so
    // stations on the surface facing the camera stay visible).
    this.labels.occluder = sphereOccluder(EARTH_RADIUS_KM * 0.998)
    this.labels.setPosition(LABEL_IDS.sun, () => {
      if (!this.sun.object.visible) return null
      this.camera.getWorldPosition(_labelCam)
      _labelSun.subVectors(this.sun.positionKm, _labelCam)
      const d = _labelSun.length()
      if (d === 0) return null
      return _labelSun.multiplyScalar(SUN_LABEL_DISTANCE_KM / d).add(_labelCam)
    })
    this.labels.setPosition(LABEL_IDS.moon, () =>
      this.moon.object.visible ? this.moon.object.position : null,
    )

    this.ephemeris = options.ephemeris
    this.onMoonPhase = options.onMoonPhase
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
        // The tracking camera is re-placed every frame too: a resize changes the
        // distance the full disk needs, and controls must not drift it.
        const placed = this.placeTrackingCamera()
        return this.keepCameraAboveSurface() || placed || this.adapting
      }),
    )
  }

  /**
   * Show a label at each ground station (on the drawn globe, turning with Earth).
   * Ids are LABEL_IDS.station(name); stations no longer listed are unanchored.
   */
  setGroundStations(stations: readonly GroundStation[]): void {
    for (const id of this.stationIds) this.labels.setPosition(id, null)
    this.stationIds = stations.map((s) => {
      const id = LABEL_IDS.station(s.name)
      // Direction of the geodetic point, on the sphere as drawn (its radius).
      const local = geodeticToEcef(s.lon, s.lat, s.heightKm ?? 0, new Vector3())
      local.setLength(EARTH_RADIUS_KM + (s.heightKm ?? 0))
      const world = new Vector3()
      this.labels.setPosition(id, () => this.earth.object.localToWorld(world.copy(local)))
      return id
    })
    this.viewport.requestRender()
  }
  /**
   * Camera behaviour:
   *  - 'earth': orbit around Earth's centre (default)
   *  - 'focus': centred on spacecraft `key`, moving with it; rotate / zoom around it
   *  - 'track': locked above spacecraft `key`, looking straight down at Earth's
   *    centre, by default far enough out that the full disk fits; its velocity is
   *    screen-up. Rotation is off; the wheel zooms (distance along the same line)
   * A null key means 'earth'.
   */
  setCameraMode(mode: CameraMode, key: string | null): void {
    const m: CameraMode = key === null ? 'earth' : mode
    const k = m === 'earth' ? null : key
    if (m === this.cameraMode && k === this.cameraKey) return
    const controls = this.controls
    if (this.cameraMode === 'track') this.camera.up.copy(upVector(this.cameraUp))
    this.cameraMode = m
    this.cameraKey = k
    this.followHasLast = false
    this.trackZoom = 1
    controls.enabled = m !== 'track'
    controls.minDistance = m === 'focus' ? FOLLOW_MIN_DISTANCE_KM : CONTROL_SETTINGS.minDistance
    if (m === 'earth') {
      controls.target.set(0, 0, 0)
      // Back out to a whole-globe view along the current direction.
      if (this.camera.position.length() < UNFOLLOW_DISTANCE_KM) {
        this.camera.position.setLength(UNFOLLOW_DISTANCE_KM)
      }
      controls.update()
    } else if (m === 'focus') {
      const pos = this.satellites.get(k ?? '')?.view.markerPosition
      if (pos) this.jumpToFollowed(pos)
    } else {
      this.placeTrackingCamera()
    }
    this.viewport.requestRender()
  }

  private get focusKey(): string | null {
    return this.cameraMode === 'focus' ? this.cameraKey : null
  }

  /** 'track' mode placement; returns whether the camera moved. */
  private placeTrackingCamera(): boolean {
    if (this.cameraMode !== 'track' || this.cameraKey === null) return false
    const entry = this.satellites.get(this.cameraKey)
    if (!entry || !Number.isFinite(this.timeMs)) return false
    if (stateAt(entry.track, this.timeMs, _trackR, _trackV) === null) return false
    const cam = this.camera
    const halfV = ((cam.fov / 2) * Math.PI) / 180
    const half = Math.min(halfV, Math.atan(Math.tan(halfV) * cam.aspect))
    const r = _trackR.length()
    const auto = Math.max(
      EARTH_RADIUS_KM / Math.sin(half * TRACK_DISK_FILL),
      r + TRACK_MIN_ABOVE_KM,
    )
    // Zoom scales the camera's height above the craft (even steps right down to it).
    // Clamp the zoom itself, not just the height, so zooming back out responds at once.
    const autoAbove = auto - r
    this.trackZoom = Math.max(this.trackZoom, TRACK_CLOSEST_ABOVE_KM / autoAbove)
    const d = r + autoAbove * this.trackZoom
    // Screen-up: the velocity's component across the line of sight.
    _trackUp.copy(_trackV).addScaledVector(_trackR, -_trackV.dot(_trackR) / (r * r))
    if (_trackUp.lengthSq() === 0) _trackUp.copy(upVector(this.cameraUp))
    _trackUp.normalize()
    _trackPos.copy(_trackR).multiplyScalar(d / r)
    if (
      cam.position.distanceToSquared(_trackPos) < 1e-6 &&
      cam.up.distanceToSquared(_trackUp) < 1e-12
    ) {
      return false
    }
    cam.position.copy(_trackPos)
    cam.up.copy(_trackUp)
    cam.lookAt(0, 0, 0)
    this.controls.target.set(0, 0, 0)
    return true
  }

  /** Re-centre on the followed craft at `pos`, closing in to FOLLOW_DISTANCE_KM. */
  private jumpToFollowed(pos: Readonly<Vector3>): void {
    const controls = this.controls
    _offset.subVectors(this.camera.position, controls.target)
    if (_offset.lengthSq() === 0) _offset.copy(pos)
    if (_offset.length() > FOLLOW_DISTANCE_KM) _offset.setLength(FOLLOW_DISTANCE_KM)
    controls.target.copy(pos)
    this.camera.position.copy(pos).add(_offset)
    this.followLast.copy(pos)
    this.followHasLast = true
    this.keepCameraAboveSurface()
    controls.update()
  }

  /** Move camera + focus with the followed craft (same offset: rotation is kept). */
  private trackFollowed(key: string, pos: Readonly<Vector3>): void {
    if (key !== this.focusKey) return
    if (!this.followHasLast) {
      this.jumpToFollowed(pos)
      return
    }
    _offset.subVectors(pos, this.followLast)
    this.controls.target.add(_offset)
    this.camera.position.add(_offset)
    this.followLast.copy(pos)
  }

  /** While following, rotating about a low craft could put the camera underground. */
  private keepCameraAboveSurface(): boolean {
    if (this.focusKey === null) return false
    const min = EARTH_RADIUS_KM + FOLLOW_MIN_ALTITUDE_KM
    if (this.camera.position.length() >= min) return false
    this.camera.position.setLength(min)
    return true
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
        this.labels.setPosition(LABEL_IDS.satellite(key), null)
        if (key === this.cameraKey) this.followHasLast = false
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
      this.labels.setPosition(LABEL_IDS.satellite(key), () => view.markerPosition)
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

  /** Exposure (EV), auto-exposure, bloom, tone curve and atmosphere. */
  setGraphics(settings: Partial<GraphicsSettings>): void {
    const { atmosphere, autoExposure, ...hdr } = settings
    this.hdr.setSettings(hdr)
    if (atmosphere !== undefined) this.setAtmosphere(atmosphere)
    if (autoExposure !== undefined && autoExposure !== this.autoExposureOn) {
      this.autoExposureOn = autoExposure
      this.autoExposure.reset()
    }
    this.viewport.requestRender()
  }

  /** Step auto-exposure (before each render); off, the offset is 0. */
  private updateExposure(): void {
    if (!this.autoExposureOn) {
      this.hdr.adaptationEv = 0
      this.adapting = false
      return
    }
    this.adapting = this.autoExposure.update({
      camera: this.camera,
      sunDirection: this.earth.sunDirection,
      earthRadiusKm: EARTH_RADIUS_KM,
      moonPositionKm: this.moon.object.visible ? this.moon.object.position : null,
      moonRadiusKm: MOON_RADIUS_KM,
      sunPositionKm: this.sun.object.visible ? this.sun.positionKm : null,
      sunRadiusKm: SUN_RADIUS_KM,
    })
    this.hdr.adaptationEv = this.autoExposure.ev
  }

  private setAtmosphere(on: boolean): void {
    this.atmosphere.setVisible(on)
    this.earth.setLook({ atmosphere: on })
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
    this.onMoonPhase?.(moonPhase(s.sunPositionKm, s.moonPositionKm, ECLIPTIC_POLE))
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
      const marker = view.markerPosition
      if (marker) this.trackFollowed(track.key, marker)
      if (track.key === this.cameraKey) this.placeTrackingCamera()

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
    if (this.cameraMode === 'focus') controls.minDistance = FOLLOW_MIN_DISTANCE_KM
    controls.enabled = this.cameraMode !== 'track'
    return controls
  }
}

const _satPos = new Vector3()
const _satVel = new Vector3()
const _estPos = new Vector3()
const _offset = new Vector3()
const _trackR = new Vector3()
const _trackV = new Vector3()
const _trackUp = new Vector3()
const _trackPos = new Vector3()
const _labelCam = new Vector3()
const _labelSun = new Vector3()

/** Half the orbital period at `t` (capped), or a default when unknown. */
function pathHalfSpanMs(track: SatelliteTrack, t: number): number {
  return Math.min((track.periodMs(t) ?? 2 * DEFAULT_PATH_HALF_SPAN_MS) / 2, MAX_PATH_HALF_SPAN_MS)
}

function upVector(up: CameraUp): Readonly<Vector3> {
  return up === 'ecliptic' ? ECLIPTIC_POLE : J2000_POLE
}
