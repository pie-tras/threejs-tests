import { Matrix4, Quaternion, Vector3 } from 'three'

/*
 * Ephemeris data layer: Sun/Moon positions and Earth/Moon orientation over time.
 *
 * Coordinate conventions (must match the API / anise-util):
 *   - Render ("world") frame is EME2000: Earth-centred, J2000 equator, Z = celestial
 *     north pole, km. OEM states in EME2000 can be drawn directly.
 *   - Times are UTC Unix milliseconds. The API converts to TDB (incl. leap seconds).
 *   - sunPositionKm: apparent Sun position from Earth's centre (lighting direction).
 *   - moonPositionKm: geometric Moon position from Earth's centre (same convention as
 *     OEM states).
 *   - earthRotation / moonRotation: row-major 3x3 taking body-fixed vectors (ITRF93 /
 *     MOON_ME) to EME2000. As quaternions they are exactly the bodies' `quaternion`
 *     in the scene.
 *
 * Data is fetched in aligned chunks (default 1 h at 60 s steps) and interpolated:
 * linear for positions (≈3 m error for the Sun, ≈1 m for the Moon at this step),
 * slerp for orientations (exact for near-uniform rotation over a minute).
 */

/** Raw API response for one sampled span. */
export interface EphemerisResponse {
  /** Untrusted wire value — checked when a chunk is built (expected 'EME2000'). */
  frame: string
  /** ITRF93 (high precision), IAU_EARTH (fallback outside ITRF93 coverage), or mixed. */
  earthFrame: string
  /** MOON_ME (DE440), IAU_MOON (fallback), or mixed. */
  moonFrame: string
  startMs: number
  stepMs: number
  count: number
  sunPositionKm: number[]
  earthRotation: number[]
  moonPositionKm: number[]
  moonRotation: number[]
}

/** Where ephemeris data comes from (HTTP API, test fixture, ...). */
export interface EphemerisSource {
  fetch(
    startMs: number,
    endMs: number,
    stepS: number,
    signal?: AbortSignal,
  ): Promise<EphemerisResponse>
}

/** Ephemeris evaluated at one instant. */
export interface EphemerisState {
  timeMs: number
  /** Sun position relative to Earth's centre, EME2000, km. */
  sunPositionKm: Vector3
  /** Earth body-fixed → EME2000 rotation. */
  earthOrientation: Quaternion
  earthFrame: string
  /** Moon position relative to Earth's centre, EME2000, km. */
  moonPositionKm: Vector3
  /** Moon body-fixed (mean Earth / polar axis) → EME2000 rotation. */
  moonOrientation: Quaternion
  moonFrame: string
}

export function createEphemerisState(): EphemerisState {
  return {
    timeMs: NaN,
    sunPositionKm: new Vector3(),
    earthOrientation: new Quaternion(),
    earthFrame: '',
    moonPositionKm: new Vector3(),
    moonOrientation: new Quaternion(),
    moonFrame: '',
  }
}

/** Fetches from the ephemeris HTTP API (`GET {baseUrl}/ephemeris?start&end&step`). */
export class HttpEphemerisSource implements EphemerisSource {
  constructor(private readonly baseUrl: string) {}

  async fetch(
    startMs: number,
    endMs: number,
    stepS: number,
    signal?: AbortSignal,
  ): Promise<EphemerisResponse> {
    const params = new URLSearchParams({
      start: String(startMs),
      end: String(endMs),
      step: String(stepS),
    })
    const res = await fetch(`${this.baseUrl.replace(/\/$/, '')}/ephemeris?${params}`, {
      signal: signal ?? null,
    })
    if (!res.ok) {
      const detail = await res.text().catch(() => '')
      throw new Error(`ephemeris request failed (${res.status}) ${detail}`.trim())
    }
    return (await res.json()) as EphemerisResponse
  }
}

class Chunk {
  readonly startMs: number
  readonly stepMs: number
  readonly endMs: number
  readonly earthFrame: string
  readonly moonFrame: string
  private readonly count: number
  private readonly sun: Float64Array
  private readonly moon: Float64Array
  private readonly earthQuats: Quaternion[]
  private readonly moonQuats: Quaternion[]

  constructor(data: EphemerisResponse) {
    if (data.frame !== 'EME2000') throw new Error(`unsupported ephemeris frame ${data.frame}`)
    if (data.count < 2) throw new Error('ephemeris chunk needs at least 2 samples')
    const n = data.count
    expectLength('sunPositionKm', data.sunPositionKm, n * 3)
    expectLength('moonPositionKm', data.moonPositionKm, n * 3)
    expectLength('earthRotation', data.earthRotation, n * 9)
    expectLength('moonRotation', data.moonRotation, n * 9)

    this.count = n
    this.startMs = data.startMs
    this.stepMs = data.stepMs
    this.endMs = data.startMs + (n - 1) * data.stepMs
    this.earthFrame = data.earthFrame
    this.moonFrame = data.moonFrame
    this.sun = Float64Array.from(data.sunPositionKm)
    this.moon = Float64Array.from(data.moonPositionKm)
    this.earthQuats = quaternionsFromRowMajor(data.earthRotation, n)
    this.moonQuats = quaternionsFromRowMajor(data.moonRotation, n)
  }

  covers(timeMs: number): boolean {
    return timeMs >= this.startMs && timeMs <= this.endMs
  }

  evaluate(timeMs: number, out: EphemerisState): void {
    const x = (timeMs - this.startMs) / this.stepMs
    const i = Math.min(Math.floor(x), this.count - 2)
    const f = x - i
    out.timeMs = timeMs
    lerpVec3(this.sun, i, f, out.sunPositionKm)
    lerpVec3(this.moon, i, f, out.moonPositionKm)
    out.earthOrientation.slerpQuaternions(this.earthQuats[i]!, this.earthQuats[i + 1]!, f)
    out.moonOrientation.slerpQuaternions(this.moonQuats[i]!, this.moonQuats[i + 1]!, f)
    out.earthFrame = this.earthFrame
    out.moonFrame = this.moonFrame
  }
}

function expectLength(name: string, arr: unknown, length: number): void {
  if (!Array.isArray(arr) || arr.length !== length) {
    throw new Error(`ephemeris field ${name} should have ${length} values`)
  }
}

/** Linear interpolation between samples i and i+1 of a packed xyz array. */
function lerpVec3(v: Float64Array, i: number, f: number, out: Vector3): void {
  const a = i * 3
  const b = a + 3
  out.set(
    v[a]! + (v[b]! - v[a]!) * f,
    v[a + 1]! + (v[b + 1]! - v[a + 1]!) * f,
    v[a + 2]! + (v[b + 2]! - v[a + 2]!) * f,
  )
}

/** Packed row-major 3x3 matrices → quaternions. */
function quaternionsFromRowMajor(r: number[], count: number): Quaternion[] {
  const m = new Matrix4()
  return Array.from({ length: count }, (_, i) => {
    const o = i * 9
    // Matrix4.set takes row-major arguments, matching the API layout.
    // prettier-ignore
    m.set(
      r[o]!, r[o + 1]!, r[o + 2]!, 0,
      r[o + 3]!, r[o + 4]!, r[o + 5]!, 0,
      r[o + 6]!, r[o + 7]!, r[o + 8]!, 0,
      0, 0, 0, 1,
    )
    return new Quaternion().setFromRotationMatrix(m)
  })
}

/** Coarsely sampled positions over a long span (for drawing paths, not animation). */
export interface Trajectories {
  startMs: number
  stepMs: number
  count: number
  /** Packed xyz, EME2000 km, relative to Earth's centre. */
  sunPositionKm: Float64Array
  moonPositionKm: Float64Array
}

export interface EphemerisCacheOptions {
  /** Span of each fetched chunk. Default 1 h. */
  chunkMs?: number
  /** Sample step within a chunk, seconds. Default 60. */
  stepS?: number
  /** Chunks kept in memory (LRU). Default 48. */
  maxChunks?: number
  /** Prefetch the next chunk when this close to the end of the current one. Default 10 min. */
  prefetchMs?: number
  /** Wait before retrying a failed chunk. Default 5 s. */
  retryMs?: number
}

/**
 * Chunked, shared ephemeris cache. One instance can serve many views; concurrent
 * requests for the same chunk are de-duplicated.
 */
export class EphemerisCache {
  private readonly chunkMs: number
  private readonly stepS: number
  private readonly maxChunks: number
  private readonly prefetchMs: number
  private readonly retryMs: number
  private readonly chunks = new Map<number, Chunk>()
  private readonly pending = new Map<number, Promise<void>>()
  private readonly failedAt = new Map<number, number>()

  constructor(
    private readonly source: EphemerisSource,
    options: EphemerisCacheOptions = {},
  ) {
    this.chunkMs = options.chunkMs ?? 3_600_000
    this.stepS = options.stepS ?? 60
    this.maxChunks = options.maxChunks ?? 48
    this.prefetchMs = options.prefetchMs ?? 600_000
    this.retryMs = options.retryMs ?? 5_000
  }

  /** Evaluate synchronously from loaded data. Returns false if not loaded yet. */
  evaluate(timeMs: number, out: EphemerisState): boolean {
    const key = this.keyFor(timeMs)
    const chunk = this.chunks.get(key)
    if (chunk?.covers(timeMs) !== true) return false
    // LRU touch
    this.chunks.delete(key)
    this.chunks.set(key, chunk)
    chunk.evaluate(timeMs, out)
    return true
  }

  /**
   * Make sure data for `timeMs` is loaded (and prefetch the next chunk near the end).
   * Resolves when `timeMs` can be evaluated; rejects if the fetch failed.
   */
  load(timeMs: number): Promise<void> {
    const key = this.keyFor(timeMs)
    if (timeMs - key > this.chunkMs - this.prefetchMs) {
      this.loadChunk(key + this.chunkMs).catch(() => {
        // Best-effort prefetch: a failure is retried when the chunk is needed.
      })
    }
    return this.loadChunk(key)
  }

  /**
   * One-off, uncached fetch of positions over [centre - halfSpan, centre + halfSpan].
   * Used for debug paths (Moon orbit, Earth orbit arc), which need far longer spans
   * than the animation chunks.
   */
  async fetchTrajectories(
    centerMs: number,
    halfSpanMs: number,
    stepS: number,
  ): Promise<Trajectories> {
    const stepMs = stepS * 1000
    const startMs = Math.floor((centerMs - halfSpanMs) / stepMs) * stepMs
    const data = await this.source.fetch(startMs, startMs + 2 * halfSpanMs, stepS)
    return {
      startMs: data.startMs,
      stepMs: data.stepMs,
      count: data.count,
      sunPositionKm: Float64Array.from(data.sunPositionKm),
      moonPositionKm: Float64Array.from(data.moonPositionKm),
    }
  }

  private keyFor(timeMs: number): number {
    return Math.floor(timeMs / this.chunkMs) * this.chunkMs
  }

  private loadChunk(key: number): Promise<void> {
    if (this.chunks.has(key)) return Promise.resolve()
    const pending = this.pending.get(key)
    if (pending) return pending

    const failed = this.failedAt.get(key)
    if (failed !== undefined && performance.now() - failed < this.retryMs) {
      return Promise.reject(new Error('ephemeris unavailable (retrying shortly)'))
    }

    const promise = this.source
      .fetch(key, key + this.chunkMs, this.stepS)
      .then((data) => {
        this.chunks.set(key, new Chunk(data))
        this.failedAt.delete(key)
        // Evict least-recently-used (Map iteration order = insertion / touch order).
        for (const oldest of this.chunks.keys()) {
          if (this.chunks.size <= this.maxChunks) break
          this.chunks.delete(oldest)
        }
      })
      .catch((err: unknown) => {
        this.failedAt.set(key, performance.now())
        throw err
      })
      .finally(() => this.pending.delete(key))
    this.pending.set(key, promise)
    return promise
  }
}
