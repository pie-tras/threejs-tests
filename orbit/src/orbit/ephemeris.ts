import { Matrix4, Quaternion, Vector3 } from 'three'

/*
 * Ephemeris data layer: Sun position and Earth orientation over time.
 *
 * Coordinate conventions (must match the API / anise-util):
 *   - Render ("world") frame is EME2000: Earth-centred, J2000 equator, Z = celestial
 *     north pole, km. OEM states in EME2000 can be drawn directly.
 *   - Times are UTC Unix milliseconds. The API converts to TDB (incl. leap seconds).
 *   - sunPositionKm: apparent Sun position from Earth's centre, EME2000.
 *   - earthRotation: row-major 3x3 taking Earth body-fixed (ITRF93) vectors to EME2000.
 *     As a quaternion it is exactly the Earth object's `quaternion` in the scene.
 *
 * Data is fetched in aligned chunks (default 1 h at 60 s steps) and interpolated:
 * linear for the Sun (sub-metre error at this step), slerp for Earth orientation
 * (exact for Earth's near-uniform spin over a minute).
 */

/** Raw API response for one sampled span. */
export interface EphemerisResponse {
  frame: 'EME2000'
  /** ITRF93 (high precision), IAU_EARTH (fallback outside ITRF93 coverage), or mixed. */
  earthFrame: string
  startMs: number
  stepMs: number
  count: number
  sunPositionKm: number[]
  earthRotation: number[]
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
}

export function createEphemerisState(): EphemerisState {
  return {
    timeMs: NaN,
    sunPositionKm: new Vector3(),
    earthOrientation: new Quaternion(),
    earthFrame: '',
  }
}

/** Fetches from the ephemeris HTTP API (`GET {baseUrl}/ephemeris?start&end&step`). */
export class HttpEphemerisSource implements EphemerisSource {
  constructor(private readonly baseUrl: string) {}

  async fetch(startMs: number, endMs: number, stepS: number, signal?: AbortSignal) {
    const params = new URLSearchParams({
      start: String(startMs),
      end: String(endMs),
      step: String(stepS),
    })
    const res = await fetch(`${this.baseUrl.replace(/\/$/, '')}/ephemeris?${params}`, { signal })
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
  private readonly sun: Float64Array
  private readonly quats: Quaternion[]

  constructor(data: EphemerisResponse) {
    if (data.frame !== 'EME2000') throw new Error(`unsupported ephemeris frame ${data.frame}`)
    if (data.count < 2) throw new Error('ephemeris chunk needs at least 2 samples')
    this.startMs = data.startMs
    this.stepMs = data.stepMs
    this.endMs = data.startMs + (data.count - 1) * data.stepMs
    this.earthFrame = data.earthFrame
    this.sun = Float64Array.from(data.sunPositionKm)

    const m = new Matrix4()
    const r = data.earthRotation
    this.quats = Array.from({ length: data.count }, (_, i) => {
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

  covers(timeMs: number): boolean {
    return timeMs >= this.startMs && timeMs <= this.endMs
  }

  evaluate(timeMs: number, out: EphemerisState): void {
    const x = (timeMs - this.startMs) / this.stepMs
    const i = Math.min(Math.floor(x), this.quats.length - 2)
    const f = x - i
    const s = this.sun
    const a = i * 3
    const b = a + 3
    out.timeMs = timeMs
    out.sunPositionKm.set(
      s[a]! + (s[b]! - s[a]!) * f,
      s[a + 1]! + (s[b + 1]! - s[a + 1]!) * f,
      s[a + 2]! + (s[b + 2]! - s[a + 2]!) * f,
    )
    out.earthOrientation.slerpQuaternions(this.quats[i]!, this.quats[i + 1]!, f)
    out.earthFrame = this.earthFrame
  }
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
    if (!chunk || !chunk.covers(timeMs)) return false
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
      this.loadChunk(key + this.chunkMs).catch(() => {}) // best effort
    }
    return this.loadChunk(key)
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
        while (this.chunks.size > this.maxChunks) {
          this.chunks.delete(this.chunks.keys().next().value!)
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
