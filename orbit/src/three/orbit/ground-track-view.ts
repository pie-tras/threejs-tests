import {
  BufferAttribute,
  BufferGeometry,
  Color,
  DynamicDrawUsage,
  Float32BufferAttribute,
  LineBasicMaterial,
  LineDashedMaterial,
  LineSegments,
  Mesh,
  OrthographicCamera,
  PlaneGeometry,
  Points,
  PointsMaterial,
  ShaderMaterial,
  Vector3,
  type IUniform,
  type Texture,
} from 'three'
import { MapControls } from 'three/addons/controls/MapControls.js'
import { SceneView, type SceneViewOptions } from '../core/scene-view'
import type { EphemerisCache, EphemerisState } from './ephemeris'
import { EphemerisFollower, type EphemerisStatus, type TimeSource } from './ephemeris-follower'
import { ECLIPTIC_POLE } from './frames'
import { EarthFixedFrame, ecefToLonLat, moonPhase, subPoint, type LonLat } from './geo'
import type { SatelliteSpec } from './globe-view'
import { DAY_NIGHT_GLSL } from './materials'
import { COLOR, joinUrl, Ktx2TextureLoader } from '../core/ktx2'
import { propagateKepler } from './orbit-math'
import { discTexture } from './satellite'
import type { SatelliteTrack } from './satellite-track'
import { GRATICULE_LATS, GRATICULE_LONS, LABEL_IDS, type GroundStation } from './labels'

/*
 * World units are degrees: x = longitude (−180…180), y = geodetic latitude
 * (−90…90), i.e. a plate carrée map. Layers are separated in z (camera looks down
 * −Z): map 0, graticule 1, tracks 2, markers 3.
 */
const MAP_W = 360
const MAP_H = 180

/** Track window around the current time, in orbital periods. */
const PAST_ORBITS = 1
const FUTURE_ORBITS = 1
/** Fallback period (unbound / unknown) and cap (keeps GEO / HEO windows bounded). */
const DEFAULT_PERIOD_MS = 100 * 60_000
const MAX_PERIOD_MS = 24 * 3_600_000
/** Samples per period, and step limits. */
const SAMPLES_PER_ORBIT = 360
const MIN_STEP_MS = 5_000
const MAX_STEP_MS = 300_000
/** Tracks are rebuilt at most this often (sim time); markers every frame. */
const TRACK_REFRESH_MS = 1000

/**
 * Dash pattern of estimated segments as fractions of the orbital period. Dashes are
 * phased by time (not by distance from the window start), so they stay pinned to
 * the track as the window slides instead of crawling along it.
 */
const DASH_FRACTION = 1 / 170
const GAP_FRACTION = 1 / 260

/**
 * Colour along the window, by τ = (t − now) / period, so the direction of travel
 * and the order of passes read at a glance:
 *   past:   fades out (opacity) and greys toward its oldest end
 *   now:    the satellite's colour, full opacity
 *   future: hue drifts away from the satellite's colour (red → orange → yellow
 *           for a red satellite) and fades partly by one orbit ahead
 */
const ALPHA_PAST_END = 0.15
const ALPHA_FUTURE_END = 0.55
const GREY_PAST_END = 0.6
const HUE_SHIFT_FUTURE_END = 0.17
const GREY = new Color(0.55, 0.55, 0.55)

/** Most zoomed in, relative to the fitted view. */
const MAX_ZOOM_FACTOR = 24

export interface GroundTrackViewOptions extends SceneViewOptions {
  /** Base URL for texture assets, e.g. `${import.meta.env.BASE_URL}textures/`. */
  /**
   * Base URL of the static assets (`textures/*.ktx2`, `basis/` transcoder), e.g.
   * `import.meta.env.BASE_URL`, or `__BASE_URL__ + '/'` in a COSMOS tool.
   */
  assetBaseUrl: string
  /** Ephemeris data (Earth orientation, Sun); without it nothing is placed. */
  ephemeris?: EphemerisCache | undefined
  onEphemerisStatus?: ((status: EphemerisStatus) => void) | undefined
  /** Clock polled every animation frame (e.g. the app's SimClock). */
  timeSource?: TimeSource | undefined
  /** Geodetic position under the pointer, or null when off the map. */
  onHover?: ((position: LonLat | null) => void) | undefined
  /** Lunar phase (0 new … 0.5 full … 1), whenever the ephemeris is applied. */
  onMoonPhase?: ((phase: number) => void) | undefined
}

interface MapUniforms {
  [name: string]: IUniform
  uDay: IUniform<Texture | null>
  uNight: IUniform<Texture | null>
  /** Unit vector to the Sun, Earth-fixed. */
  uSunDir: IUniform<Vector3>
  /** 0 until the Sun direction is known (map shown fully lit). */
  uHasSun: IUniform<number>
}

const MAP_VERTEX = /* glsl */ `
  varying vec2 vUv;
  void main() {
    vUv = uv;
    gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
  }
`

/*
 * Day / night by the solar elevation at each map point: the geodetic surface normal
 * from (lon, lat) dotted with the Sun direction gives sin(elevation). Full day above
 * the apparent horizon (+0.83°: refraction + solar radius), full night below civil
 * twilight (−6°), blended between. Night shows the city-lights map over a dimmed
 * day map. Textures are sRGB (decoded on sampling); output is converted back.
 */
const MAP_FRAGMENT = /* glsl */ `
  uniform sampler2D uDay;
  uniform sampler2D uNight;
  uniform vec3 uSunDir;
  uniform float uHasSun;
  varying vec2 vUv;

  const float PI = 3.141592653589793;
  ${DAY_NIGHT_GLSL}

  void main() {
    float lon = (vUv.x - 0.5) * 2.0 * PI;
    float lat = (vUv.y - 0.5) * PI;
    vec3 n = vec3(cos(lat) * cos(lon), cos(lat) * sin(lon), sin(lat));
    float day = mix(1.0, daylight(dot(n, uSunDir)), uHasSun);
    // KTX2 maps are stored top row first: flip v (see core/ktx2.ts).
    vec2 uv = vec2(vUv.x, 1.0 - vUv.y);
    vec3 dayColor = texture2D(uDay, uv).rgb;
    vec3 lights = texture2D(uNight, uv).rgb;
    gl_FragColor = vec4(mix(nightSide(dayColor, lights), dayColor, day), 1.0);
    #include <colorspace_fragment>
  }
`

interface GroundSatellite {
  track: SatelliteTrack
  color: string
  dataColor: Color
  estimateColor: Color
  data: LineSegments<BufferGeometry, LineBasicMaterial>
  estimate: LineSegments<BufferGeometry, LineDashedMaterial>
  marker: Points<BufferGeometry, PointsMaterial>
  /** Dash pattern (seconds), fixed on the first build so it never changes under the eye. */
  dash: { dashS: number; gapS: number } | null
  /** Sim time the tracks were last built for (NaN = never). */
  builtAt: number
  pendingLoad: boolean
}

/**
 * 2D ground-track scene: day map with a live night overlay (terminator from the
 * ANISE Sun / Earth orientation), graticule, and each spacecraft's sub-satellite
 * track over ± one orbit, colour-ramped by time (see HUE_SHIFT_FUTURE_END).
 *
 *   - solid: from OEM data (Hermite-interpolated states)
 *   - dashed, lighter tint: two-body estimate from the nearest OEM state, outside
 *     the data's coverage (same convention as the globe view)
 *
 * Sub-solar / sub-lunar points and satellite names are HTML labels the host
 * renders and binds with `bindLabels` (ids in GROUND_LABELS); the view positions
 * them.
 *
 * Pan (drag) and zoom-to-cursor (wheel); double-click fits. Stays fitted through
 * resizes until the user pans / zooms.
 */
export class GroundTrackView extends SceneView<OrthographicCamera> {
  readonly controls: MapControls
  private readonly uniforms: MapUniforms
  private readonly follower: EphemerisFollower | null
  private readonly frame = new EarthFixedFrame()
  private readonly satellites = new Map<string, GroundSatellite>()
  private readonly onMoonPhase: ((phase: number) => void) | undefined
  private timeSource: TimeSource | null = null
  private timeMs = NaN
  private fitZoom = 1
  private autoFit = true
  private stationIds: string[] = []
  private readonly ktx2: Ktx2TextureLoader

  constructor(container: HTMLElement, options: GroundTrackViewOptions) {
    super(container, new OrthographicCamera(-1, 1, 1, -1, 0.1, 1000), {
      background: 0x0b0d12,
      ...options,
    })
    this.camera.position.set(0, 0, 100)

    // --- Map -----------------------------------------------------------------------
    this.uniforms = {
      uDay: { value: null },
      uNight: { value: null },
      uSunDir: { value: new Vector3(1, 0, 0) },
      uHasSun: { value: 0 },
    }
    const map = new Mesh(
      new PlaneGeometry(MAP_W, MAP_H),
      new ShaderMaterial({
        vertexShader: MAP_VERTEX,
        fragmentShader: MAP_FRAGMENT,
        uniforms: this.uniforms,
        depthTest: false,
        depthWrite: false,
      }),
    )
    map.name = 'map'
    this.scene.add(map)
    this.ktx2 = new Ktx2TextureLoader(
      this.viewport.renderer,
      joinUrl(options.assetBaseUrl, 'basis/'),
    )
    this.onDispose(() => this.ktx2.dispose())
    const textures = joinUrl(options.assetBaseUrl, 'textures/')
    this.loadTexture(joinUrl(textures, 'earth-day.ktx2'), 'uDay')
    this.loadTexture(joinUrl(textures, 'earth-night.ktx2'), 'uNight')
    this.onDispose(() => {
      this.uniforms.uDay.value?.dispose()
      this.uniforms.uNight.value?.dispose()
    })

    this.scene.add(createGraticule())
    this.anchorGraticuleLabels()

    this.onMoonPhase = options.onMoonPhase

    // --- Controls ------------------------------------------------------------------
    this.controls = new MapControls(this.camera, this.viewport.canvas)
    Object.assign(this.controls, {
      enableRotate: false,
      screenSpacePanning: true,
      zoomToCursor: true,
      enableDamping: true,
      dampingFactor: 0.25,
      zoomSpeed: 1.4,
    })
    this.bindControls(this.controls)
    const onStart = (): void => {
      this.autoFit = false
    }
    const onChange = (): void => this.clampToMap()
    this.controls.addEventListener('start', onStart)
    this.controls.addEventListener('change', onChange)
    this.onDispose(() => {
      this.controls.removeEventListener('start', onStart)
      this.controls.removeEventListener('change', onChange)
    })
    this.listen('dblclick', () => this.fit())
    this.onDispose(
      this.viewport.onResize(() => {
        if (this.autoFit) this.fit()
        else this.updateZoomLimits()
      }),
    )
    // Dashes are in seconds; halve their length per zoom octave so they keep roughly
    // the same on-screen size. Powers of two keep the time phase (see buildTrack).
    this.onDispose(
      this.viewport.onRender(() => {
        const octave = Math.max(0, Math.round(Math.log2(this.camera.zoom / this.fitZoom)))
        for (const s of this.satellites.values()) s.estimate.material.scale = 2 ** octave
      }, null),
    )

    const onHover = options.onHover
    if (onHover) {
      this.listen('pointermove', (e) => onHover(this.pick(e.clientX, e.clientY)))
      this.listen('pointerleave', () => onHover(null))
    }

    // --- Time ----------------------------------------------------------------------
    this.follower = options.ephemeris
      ? new EphemerisFollower(
          options.ephemeris,
          (s) => this.applyEphemeris(s),
          options.onEphemerisStatus,
        )
      : null
    this.timeSource = options.timeSource ?? null
    this.onDispose(
      this.viewport.onFrame(() => {
        const t = this.timeSource?.now()
        if (t !== undefined && t !== this.timeMs) this.setTime(t)
        return false // setTime requests a render itself when something changed
      }),
    )
    this.onDispose(() => {
      this.follower?.dispose()
      for (const s of this.satellites.values()) disposeSatellite(s)
      this.satellites.clear()
    })

    // The viewport sized itself synchronously on construction (before onResize above
    // was registered), so fit to that size now.
    this.fit()
  }

  /** Set the displayed time (UTC Unix ms). */
  setTime(timeMs: number): void {
    this.timeMs = timeMs
    if (this.disposed) return
    this.follower?.setTime(timeMs)
    this.updateSatellites()
  }

  /** Poll `source` every frame for the current time (null to stop). */
  setTimeSource(source: TimeSource | null): void {
    this.timeSource = source
    if (source) this.setTime(source.now())
  }

  /** Set the spacecraft to draw (diffed by OEM key; a new track or colour rebuilds it). */
  setSatellites(specs: readonly SatelliteSpec[]): void {
    const wanted = new Map(specs.map((s) => [s.track.key, s]))
    for (const [key, entry] of this.satellites) {
      const spec = wanted.get(key)
      if (spec?.track !== entry.track || entry.color !== String(spec.color)) {
        disposeSatellite(entry)
        this.satellites.delete(key)
        this.labels.setPosition(LABEL_IDS.satellite(key), null)
      }
    }
    for (const [key, spec] of wanted) {
      if (this.satellites.has(key)) continue
      const entry = createSatellite(spec)
      this.scene.add(entry.estimate, entry.data, entry.marker)
      this.satellites.set(key, entry)
    }
    this.updateSatellites()
    this.requestRender()
  }

  /** Show a label at each ground station (ids LABEL_IDS.station(name)). */
  setGroundStations(stations: readonly GroundStation[]): void {
    for (const id of this.stationIds) this.labels.setPosition(id, null)
    this.stationIds = stations.map((s) => {
      const id = LABEL_IDS.station(s.name)
      this.labels.setPosition(id, new Vector3(wrapLon(s.lon), s.lat, 2))
      return id
    })
    this.requestRender()
  }

  /** Fit the whole map in the view, centred, and keep it fitted on resize. */
  fit(): void {
    this.autoFit = true
    this.updateZoomLimits()
    this.camera.zoom = this.fitZoom
    this.camera.position.set(0, 0, 100)
    this.controls.target.set(0, 0, 0)
    this.camera.updateProjectionMatrix()
    this.controls.update()
    this.requestRender()
  }

  /** Geodetic lon / lat under a client (CSS) coordinate, or null when off the map. */
  pick(clientX: number, clientY: number): LonLat | null {
    const rect = this.viewport.canvas.getBoundingClientRect()
    if (rect.width === 0 || rect.height === 0) return null
    _ndc
      .set(
        ((clientX - rect.left) / rect.width) * 2 - 1,
        -((clientY - rect.top) / rect.height) * 2 + 1,
        0,
      )
      .unproject(this.camera)
    if (Math.abs(_ndc.x) > MAP_W / 2 || Math.abs(_ndc.y) > MAP_H / 2) return null
    return { lon: _ndc.x, lat: _ndc.y }
  }

  // --- Ephemeris / satellites --------------------------------------------------------

  private applyEphemeris(s: EphemerisState): void {
    this.frame.setReference(s.earthOrientation, s.timeMs)
    const sun = this.frame.toFixed(s.sunPositionKm, s.timeMs, this.uniforms.uSunDir.value)
    sun.normalize()
    this.uniforms.uHasSun.value = 1
    subPoint(sun, _ll)
    this.labels.setPosition(LABEL_IDS.sun, _p.set(_ll.lon, _ll.lat, 3))
    subPoint(this.frame.toFixed(s.moonPositionKm, s.timeMs, _p), _ll)
    this.labels.setPosition(LABEL_IDS.moon, _p.set(_ll.lon, _ll.lat, 3))
    this.onMoonPhase?.(moonPhase(s.sunPositionKm, s.moonPositionKm, ECLIPTIC_POLE))
    // Tracks are rebuilt against the new Earth orientation.
    for (const entry of this.satellites.values()) entry.builtAt = NaN
    this.updateSatellites()
    this.requestRender()
  }

  private updateSatellites(): void {
    const t = this.timeMs
    if (!Number.isFinite(t) || !this.frame.ready) return
    for (const entry of this.satellites.values()) this.updateSatellite(entry, t)
  }

  private updateSatellite(entry: GroundSatellite, t: number): void {
    const { track } = entry
    const tRef = track.clampTime(t)
    if (!track.evaluate(tRef, _p, _v)) {
      this.loadAndRetry(entry, tRef, tRef)
      return
    }

    // Marker every call: interpolated in coverage, two-body estimate outside it.
    const covered = track.covers(t)
    if (covered || propagateKepler(_p, _v, (t - tRef) / 1000, _p)) {
      this.frame.toFixed(_p, t, _p)
      ecefToLonLat(_p, _ll)
      entry.marker.position.set(_ll.lon, _ll.lat, 3)
      entry.marker.material.color.copy(covered ? entry.dataColor : entry.estimateColor)
      entry.marker.visible = true
      this.labels.setPosition(LABEL_IDS.satellite(track.key), entry.marker.position)
    } else {
      entry.marker.visible = false
      this.labels.setPosition(LABEL_IDS.satellite(track.key), null)
    }
    this.requestRender()

    if (Math.abs(t - entry.builtAt) < TRACK_REFRESH_MS) return
    const period = Math.min(track.periodMs(tRef) ?? DEFAULT_PERIOD_MS, MAX_PERIOD_MS)
    const from = t - PAST_ORBITS * period
    const to = t + FUTURE_ORBITS * period
    if (!track.isLoaded(from, to)) {
      this.loadAndRetry(entry, from, to)
      return
    }
    entry.dash ??= { dashS: (period * DASH_FRACTION) / 1000, gapS: (period * GAP_FRACTION) / 1000 }
    entry.estimate.material.dashSize = entry.dash.dashS
    entry.estimate.material.gapSize = entry.dash.gapS
    buildTrack(entry, this.frame, from, to, t, period)
    entry.builtAt = t
  }

  private loadAndRetry(entry: GroundSatellite, from: number, to: number): void {
    if (entry.pendingLoad || this.disposed) return
    entry.pendingLoad = true
    entry.track.load(from, to).then(
      () => {
        entry.pendingLoad = false
        if (!this.disposed && this.satellites.get(entry.track.key) === entry) {
          this.updateSatellites()
        }
      },
      (err: unknown) => {
        entry.pendingLoad = false
        console.warn(`[GroundTrackView] failed to load states for OEM ${entry.track.key}`, err)
      },
    )
  }

  // --- Camera ----------------------------------------------------------------------

  /**
   * Graticule labels pinned to the visible map's left (latitudes) and top
   * (longitudes) edges, so they stay readable at any pan / zoom; a line out of view
   * hides its label.
   */
  private anchorGraticuleLabels(): void {
    const edges = (): { left: number; top: number; halfW: number; halfH: number } => {
      const { width, height } = this.viewport.size
      const zoom = this.camera.zoom
      const halfW = width / (2 * zoom)
      const halfH = height / (2 * zoom)
      const { x, y } = this.camera.position
      return {
        left: Math.max(x - halfW, -MAP_W / 2),
        top: Math.min(y + halfH, MAP_H / 2),
        halfW,
        halfH,
      }
    }
    for (const lat of GRATICULE_LATS) {
      const p = new Vector3()
      this.labels.setPosition(LABEL_IDS.lat(lat), () => {
        const e = edges()
        const y = this.camera.position.y
        return Math.abs(lat - y) < e.halfH * 0.97 ? p.set(e.left, lat, 4) : null
      })
    }
    for (const lon of GRATICULE_LONS) {
      const p = new Vector3()
      this.labels.setPosition(LABEL_IDS.lon(lon), () => {
        const e = edges()
        const x = this.camera.position.x
        return Math.abs(lon - x) < e.halfW * 0.97 ? p.set(lon, e.top, 4) : null
      })
    }
  }

  private updateZoomLimits(): void {
    const { width, height } = this.viewport.size
    if (width <= 0 || height <= 0) return
    this.fitZoom = Math.min(width / MAP_W, height / MAP_H)
    this.controls.minZoom = this.fitZoom
    this.controls.maxZoom = this.fitZoom * MAX_ZOOM_FACTOR
    if (this.camera.zoom < this.fitZoom) {
      this.camera.zoom = this.fitZoom
      this.camera.updateProjectionMatrix()
    }
    this.clampToMap()
  }

  /** Keep the map covering the view where it can (centred on an axis where it can't). */
  private clampToMap(): void {
    const { width, height } = this.viewport.size
    const zoom = this.camera.zoom
    if (width <= 0 || height <= 0 || zoom <= 0) return
    const target = this.controls.target
    const dx = clampCentre(target.x, width / (2 * zoom), MAP_W / 2) - target.x
    const dy = clampCentre(target.y, height / (2 * zoom), MAP_H / 2) - target.y
    if (dx === 0 && dy === 0) return
    target.x += dx
    target.y += dy
    this.camera.position.x += dx
    this.camera.position.y += dy
  }

  private loadTexture(url: string, uniform: 'uDay' | 'uNight'): void {
    const anisotropy = this.viewport.renderer.capabilities.getMaxAnisotropy()
    this.ktx2.load(url, { colorSpace: COLOR, anisotropy }).then(
      (texture) => {
        if (this.disposed) {
          texture.dispose()
          return
        }
        this.uniforms[uniform].value = texture
        this.requestRender()
      },
      (err: unknown) => console.error(`[GroundTrackView] failed to load ${url}`, err),
    )
  }

  private listen<K extends keyof HTMLElementEventMap>(
    type: K,
    fn: (e: HTMLElementEventMap[K]) => void,
  ): void {
    const canvas = this.viewport.canvas
    canvas.addEventListener(type, fn)
    this.onDispose(() => canvas.removeEventListener(type, fn))
  }
}

const _p = new Vector3()
const _v = new Vector3()
const _ndc = new Vector3()
const _ll: LonLat = { lon: 0, lat: 0 }

function clampCentre(c: number, halfView: number, halfMap: number): number {
  return halfView >= halfMap ? 0 : Math.min(Math.max(c, -halfMap + halfView), halfMap - halfView)
}

// --- Track building ----------------------------------------------------------------

interface TrackPoint {
  lon: number
  lat: number
  /** Sim time, UTC ms. */
  t: number
}

/**
 * Segment pairs with per-vertex colour (RGBA, time-ramped; see GREY_* / HUE_* /
 * ALPHA_*) and dash phase.
 *
 * Dash phase is time since the OEM's start, in seconds, reduced modulo the dash
 * period at each segment's start: a given instant always lands on the same part
 * of the pattern, whichever window it was built in, so dashes don't crawl. (The
 * material's dash scale only ever doubles, which keeps that property; see the
 * view's onRender.)
 */
class SegmentBuffer {
  readonly xyz: number[] = []
  readonly dist: number[] = []
  readonly rgba: number[] = []

  constructor(
    private readonly color: Color,
    private readonly now: number,
    private readonly period: number,
    private readonly anchorMs: number,
    private readonly dashPeriodS: number,
  ) {}

  add(a: TrackPoint, b: TrackPoint): void {
    const t0 = (a.t - this.anchorMs) / 1000
    const p = this.dashPeriodS
    const d0 = p > 0 ? ((t0 % p) + p) % p : 0
    this.xyz.push(a.lon, a.lat, 2, b.lon, b.lat, 2)
    this.dist.push(d0, d0 + (b.t - a.t) / 1000)
    this.pushColor(a.t)
    this.pushColor(b.t)
  }

  private pushColor(t: number): void {
    const tau = (t - this.now) / this.period
    let alpha: number
    if (tau < 0) {
      const f = Math.min(-tau / PAST_ORBITS, 1)
      _c.copy(this.color).lerp(GREY, GREY_PAST_END * f)
      alpha = 1 - (1 - ALPHA_PAST_END) * f
    } else {
      const f = Math.min(tau / FUTURE_ORBITS, 1)
      _c.copy(this.color).offsetHSL(HUE_SHIFT_FUTURE_END * f, 0, 0)
      alpha = 1 - (1 - ALPHA_FUTURE_END) * f
    }
    this.rgba.push(_c.r, _c.g, _c.b, alpha)
  }
}

const _c = new Color()

/**
 * Sample the sub-satellite point over [from, to] (through `now` exactly) and split
 * it into solid (data) and dashed (estimate) segments, cut at the antimeridian.
 */
function buildTrack(
  entry: GroundSatellite,
  frame: EarthFixedFrame,
  from: number,
  to: number,
  now: number,
  period: number,
): void {
  const { track } = entry
  const step = Math.min(Math.max(period / SAMPLES_PER_ORBIT, MIN_STEP_MS), MAX_STEP_MS)
  // Step-aligned grid (so the line doesn't shimmer as time advances), plus the ends
  // and `now` exactly, so the track passes through the marker.
  const times: number[] = [from]
  for (let t = Math.ceil(from / step) * step; t < to; t += step) if (t > from) times.push(t)
  times.push(to)
  const k = times.findIndex((t) => t >= now)
  if (k > 0 && times[k] !== now) times.splice(k, 0, now)

  // Reference states for the estimate: the coverage edge nearest each sample.
  const refs = new Map<number, { r: Vector3; v: Vector3 } | null>()
  const refState = (tRef: number): { r: Vector3; v: Vector3 } | null => {
    let s = refs.get(tRef)
    if (s === undefined) {
      const r = new Vector3()
      const v = new Vector3()
      s = track.evaluate(tRef, r, v) ? { r, v } : null
      refs.set(tRef, s)
    }
    return s
  }

  const samples: (TrackPoint & { data: boolean })[] = []
  for (const t of times) {
    let ok: boolean
    const data = track.covers(t)
    if (data) {
      ok = track.evaluate(t, _p)
    } else {
      const tRef = track.clampTime(t)
      const ref = refState(tRef)
      ok = ref !== null && propagateKepler(ref.r, ref.v, (t - tRef) / 1000, _p)
    }
    if (!ok) continue
    frame.toFixed(_p, t, _p)
    ecefToLonLat(_p, _ll)
    samples.push({ lon: _ll.lon, lat: _ll.lat, t, data })
  }

  const anchor = track.summary.startMs
  const dashPeriodS = entry.dash ? entry.dash.dashS + entry.dash.gapS : 0
  const solid = new SegmentBuffer(entry.dataColor, now, period, anchor, dashPeriodS)
  const dashed = new SegmentBuffer(entry.estimateColor, now, period, anchor, dashPeriodS)
  for (let i = 1; i < samples.length; i++) {
    const a = samples[i - 1]!
    const b = samples[i]!
    const buf = a.data && b.data ? solid : dashed
    const dLon = b.lon - a.lon
    if (Math.abs(dLon) <= 180) {
      buf.add(a, b)
      continue
    }
    // Crosses the antimeridian: split at ±180 with lat / time interpolated there.
    const edge = dLon > 0 ? -180 : 180 // a's side
    const bUnwrapped = b.lon - Math.sign(dLon) * 360
    const f = (edge - a.lon) / (bUnwrapped - a.lon)
    const lat = a.lat + (b.lat - a.lat) * f
    const t = a.t + (b.t - a.t) * f
    buf.add(a, { lon: edge, lat, t })
    buf.add({ lon: -edge, lat, t }, b)
  }
  setSegments(entry.data, solid)
  setSegments(entry.estimate, dashed)
}

/** Write segment pairs into a LineSegments geometry, reusing its buffers. */
function setSegments(line: LineSegments, buf: SegmentBuffer): void {
  const count = buf.xyz.length / 3
  const geometry = line.geometry
  let pos = geometry.getAttribute('position') as BufferAttribute | undefined
  let dist = geometry.getAttribute('lineDistance') as BufferAttribute | undefined
  let color = geometry.getAttribute('color') as BufferAttribute | undefined
  if (!pos || !dist || !color || pos.count < count) {
    const capacity = Math.max(count, Math.ceil((pos?.count ?? 0) * 1.5), 64)
    pos = new BufferAttribute(new Float32Array(capacity * 3), 3).setUsage(DynamicDrawUsage)
    dist = new BufferAttribute(new Float32Array(capacity), 1).setUsage(DynamicDrawUsage)
    color = new BufferAttribute(new Float32Array(capacity * 4), 4).setUsage(DynamicDrawUsage)
    geometry.setAttribute('position', pos)
    geometry.setAttribute('lineDistance', dist)
    geometry.setAttribute('color', color)
  }
  ;(pos.array as Float32Array).set(buf.xyz)
  ;(dist.array as Float32Array).set(buf.dist)
  ;(color.array as Float32Array).set(buf.rgba)
  pos.needsUpdate = true
  dist.needsUpdate = true
  color.needsUpdate = true
  geometry.setDrawRange(0, count)
  line.visible = count >= 2
}

// --- Scene objects -------------------------------------------------------------------

function createSatellite(spec: SatelliteSpec): GroundSatellite {
  const color = String(spec.color)
  const dataColor = new Color(spec.color)
  // Less white than the globe's estimate tint: dashes already say "estimate", and a
  // saturated colour keeps the time ramp (hue shift) visible.
  const estimateColor = dataColor.clone().lerp(new Color(0xffffff), 0.2)
  const key = spec.track.key

  // Colour and opacity come per vertex (RGBA; see SegmentBuffer).
  const data = new LineSegments(
    new BufferGeometry(),
    new LineBasicMaterial({ vertexColors: true, transparent: true }),
  )
  data.name = `ground-${key}-data`
  const estimate = new LineSegments(
    new BufferGeometry(),
    new LineDashedMaterial({ vertexColors: true, transparent: true, dashSize: 1, gapSize: 1 }),
  )
  estimate.name = `ground-${key}-estimate`
  for (const line of [data, estimate]) {
    line.visible = false
    line.frustumCulled = false // rebuilt in place; bounds would go stale
  }
  const marker = createMarker(dataColor, 11)
  marker.name = `ground-${key}-marker`
  marker.visible = false

  return {
    track: spec.track,
    color,
    dataColor,
    estimateColor,
    data,
    estimate,
    marker,
    dash: null,
    builtAt: NaN,
    pendingLoad: false,
  }
}

function disposeSatellite(s: GroundSatellite): void {
  for (const obj of [s.data, s.estimate, s.marker]) {
    obj.removeFromParent()
    obj.geometry.dispose()
  }
  s.data.material.dispose()
  s.estimate.material.dispose()
  s.marker.material.map = null // shared disc texture
  s.marker.material.dispose()
}

function wrapLon(lon: number): number {
  return ((((lon + 180) % 360) + 360) % 360) - 180
}

/** Constant-pixel-size round marker. */
function createMarker(
  color: Color | number,
  sizePx: number,
): Points<BufferGeometry, PointsMaterial> {
  const geometry = new BufferGeometry()
  geometry.setAttribute('position', new Float32BufferAttribute([0, 0, 0], 3))
  const marker = new Points(
    geometry,
    new PointsMaterial({
      color,
      size: sizePx,
      sizeAttenuation: false,
      map: discTexture(),
      alphaTest: 0.5,
    }),
  )
  marker.frustumCulled = false
  return marker
}

/** Lines every 30° (equator and prime meridian brighter). */
function createGraticule(): LineSegments {
  const xyz: number[] = []
  const colors: number[] = []
  const add = (ax: number, ay: number, bx: number, by: number, strong: boolean): void => {
    const c = strong ? 0.45 : 0.22
    xyz.push(ax, ay, 1, bx, by, 1)
    colors.push(c, c, c, c, c, c)
  }
  for (const lon of GRATICULE_LONS) add(lon, -90, lon, 90, lon === 0)
  for (const lat of GRATICULE_LATS) add(-180, lat, 180, lat, lat === 0)
  const geometry = new BufferGeometry()
  geometry.setAttribute('position', new Float32BufferAttribute(xyz, 3))
  geometry.setAttribute('color', new Float32BufferAttribute(colors, 3))
  const lines = new LineSegments(
    geometry,
    new LineBasicMaterial({ vertexColors: true, transparent: true, opacity: 0.6 }),
  )
  lines.name = 'graticule'
  return lines
}
