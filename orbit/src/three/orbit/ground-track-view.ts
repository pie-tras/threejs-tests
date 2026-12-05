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
import { EarthFixedFrame, ecefToLonLat, type LonLat } from './geo'
import type { SatelliteSpec } from './globe-view'
import { loadColorTexture } from './materials'
import { propagateKepler } from './orbit-math'
import { discTexture } from './satellite'
import type { SatelliteTrack } from './satellite-track'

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

/** Dash pattern of estimated track segments, CSS px (constant at any zoom). */
const DASH_PX = 7
const GAP_PX = 5
/** Most zoomed in, relative to the fitted view. */
const MAX_ZOOM_FACTOR = 24

export interface GroundTrackViewOptions extends SceneViewOptions {
  /** Base URL for texture assets, e.g. `${import.meta.env.BASE_URL}textures/`. */
  textureBaseUrl: string
  /** Ephemeris data (Earth orientation, Sun); without it nothing is placed. */
  ephemeris?: EphemerisCache | undefined
  onEphemerisStatus?: ((status: EphemerisStatus) => void) | undefined
  /** Clock polled every animation frame (e.g. the app's SimClock). */
  timeSource?: TimeSource | undefined
  /** Geodetic position under the pointer, or null when off the map. */
  onHover?: ((position: LonLat | null) => void) | undefined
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

  void main() {
    float lon = (vUv.x - 0.5) * 2.0 * PI;
    float lat = (vUv.y - 0.5) * PI;
    vec3 n = vec3(cos(lat) * cos(lon), cos(lat) * sin(lon), sin(lat));
    float sinElev = dot(n, uSunDir);
    float day = mix(1.0, smoothstep(-0.1045, 0.0145, sinElev), uHasSun);

    vec3 dayColor = texture2D(uDay, vUv).rgb;
    vec3 nightColor = dayColor * 0.06 + texture2D(uNight, vUv).rgb;
    gl_FragColor = vec4(mix(nightColor, dayColor, day), 1.0);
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
  /** Sim time the tracks were last built for (NaN = never). */
  builtAt: number
  pendingLoad: boolean
}

/**
 * 2D ground-track scene: day map with a live night overlay (terminator from the
 * ANISE Sun / Earth orientation), graticule, subsolar point, and each spacecraft's
 * sub-satellite track over ± one orbit.
 *
 *   - solid: from OEM data (Hermite-interpolated states)
 *   - dashed, lighter tint: two-body estimate from the nearest OEM state, outside
 *     the data's coverage (same convention as the globe view)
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
  private readonly subsolar: Points<BufferGeometry, PointsMaterial>
  private timeSource: TimeSource | null = null
  private timeMs = NaN
  private fitZoom = 1
  private autoFit = true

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
    this.loadTexture(options.textureBaseUrl, 'day3600x1800.jpg', 'uDay')
    this.loadTexture(options.textureBaseUrl, 'night3600x1800.jpg', 'uNight')
    this.onDispose(() => {
      this.uniforms.uDay.value?.dispose()
      this.uniforms.uNight.value?.dispose()
    })

    this.scene.add(createGraticule())

    this.subsolar = createMarker(0xffd54f, 13)
    this.subsolar.name = 'subsolar'
    this.subsolar.visible = false
    this.scene.add(this.subsolar)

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
    // Dash lengths are in world units (degrees); scale them so they stay DASH_PX on screen.
    this.onDispose(
      this.viewport.onRender(() => {
        for (const s of this.satellites.values()) s.estimate.material.scale = this.camera.zoom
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
    // Subsolar point: where the geodetic surface normal points at the Sun.
    this.subsolar.position.set(
      Math.atan2(sun.y, sun.x) * RAD,
      Math.asin(Math.min(Math.max(sun.z, -1), 1)) * RAD,
      3,
    )
    this.subsolar.visible = true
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
    } else {
      entry.marker.visible = false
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

  private loadTexture(base: string, file: string, uniform: 'uDay' | 'uNight'): void {
    const url = base.endsWith('/') ? base + file : `${base}/${file}`
    loadColorTexture(url).then(
      (texture) => {
        if (this.disposed) {
          texture.dispose()
          return
        }
        this.uniforms[uniform].value = texture
        this.requestRender()
      },
      (err: unknown) => console.error(`[GroundTrackView] failed to load ${file}`, err),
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

const RAD = 180 / Math.PI
const _p = new Vector3()
const _v = new Vector3()
const _ndc = new Vector3()
const _ll: LonLat = { lon: 0, lat: 0 }

function clampCentre(c: number, halfView: number, halfMap: number): number {
  return halfView >= halfMap ? 0 : Math.min(Math.max(c, -halfMap + halfView), halfMap - halfView)
}

// --- Track building ----------------------------------------------------------------

/** Growable packed-xyz buffer for segment pairs, plus cumulative dash distances. */
class SegmentBuffer {
  xyz: number[] = []
  dist: number[] = []
  private run = 0

  /** Segment a→b; consecutive segments continue the dash pattern unless `restart`. */
  add(ax: number, ay: number, bx: number, by: number, z: number, restart: boolean): void {
    if (restart) this.run = 0
    const len = Math.hypot(bx - ax, by - ay)
    this.xyz.push(ax, ay, z, bx, by, z)
    this.dist.push(this.run, this.run + len)
    this.run += len
  }
}

interface TrackSample {
  lon: number
  lat: number
  data: boolean
}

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

  const samples: TrackSample[] = []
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
    samples.push({ lon: _ll.lon, lat: _ll.lat, data })
  }

  const solid = new SegmentBuffer()
  const dashed = new SegmentBuffer()
  let prevKind: SegmentBuffer | null = null
  for (let i = 1; i < samples.length; i++) {
    const a = samples[i - 1]!
    const b = samples[i]!
    const buf = a.data && b.data ? solid : dashed
    let restart = buf !== prevKind
    prevKind = buf
    const dLon = b.lon - a.lon
    if (Math.abs(dLon) <= 180) {
      buf.add(a.lon, a.lat, b.lon, b.lat, 2, restart)
      continue
    }
    // Crosses the antimeridian: split at ±180 with the latitude interpolated there.
    const edge = dLon > 0 ? -180 : 180 // a's side
    const bUnwrapped = b.lon - Math.sign(dLon) * 360
    const f = (edge - a.lon) / (bUnwrapped - a.lon)
    const latEdge = a.lat + (b.lat - a.lat) * f
    buf.add(a.lon, a.lat, edge, latEdge, 2, restart)
    restart = false
    buf.add(-edge, latEdge, b.lon, b.lat, 2, restart)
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
  if (!pos || !dist || pos.count < count) {
    const capacity = Math.max(count, Math.ceil((pos?.count ?? 0) * 1.5), 64)
    pos = new BufferAttribute(new Float32Array(capacity * 3), 3).setUsage(DynamicDrawUsage)
    dist = new BufferAttribute(new Float32Array(capacity), 1).setUsage(DynamicDrawUsage)
    geometry.setAttribute('position', pos)
    geometry.setAttribute('lineDistance', dist)
  }
  ;(pos.array as Float32Array).set(buf.xyz)
  ;(dist.array as Float32Array).set(buf.dist)
  pos.needsUpdate = true
  dist.needsUpdate = true
  geometry.setDrawRange(0, count)
  line.visible = count >= 2
}

// --- Scene objects -------------------------------------------------------------------

function createSatellite(spec: SatelliteSpec): GroundSatellite {
  const color = String(spec.color)
  const dataColor = new Color(spec.color)
  const estimateColor = dataColor.clone().lerp(new Color(0xffffff), 0.45)
  const key = spec.track.key

  const data = new LineSegments(new BufferGeometry(), new LineBasicMaterial({ color: dataColor }))
  data.name = `ground-${key}-data`
  const estimate = new LineSegments(
    new BufferGeometry(),
    new LineDashedMaterial({
      color: estimateColor,
      dashSize: DASH_PX,
      gapSize: GAP_PX,
      transparent: true,
      opacity: 0.8,
    }),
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
  for (let lon = -150; lon <= 150; lon += 30) add(lon, -90, lon, 90, lon === 0)
  for (let lat = -60; lat <= 60; lat += 30) add(-180, lat, 180, lat, lat === 0)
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
