import { Vector3 } from 'three'
import type { OemClient, OemStates, OemSummary } from './oem-client'
import { periodMs } from './orbit-math'

export interface SatelliteTrackOptions {
  /** Span of each fetched chunk. Default 1 h. */
  chunkMs?: number
  /** Sample step from the API, seconds. Default 30. */
  stepS?: number
  /** Wait before retrying a failed chunk. Default 5 s. */
  retryMs?: number
}

class StateChunk {
  readonly times: Float64Array
  readonly pos: Float64Array
  readonly vel: Float64Array

  constructor(data: OemStates) {
    this.times = Float64Array.from(data.timesMs)
    this.pos = Float64Array.from(data.positionKm)
    this.vel = Float64Array.from(data.velocityKmS)
  }

  get startMs(): number {
    return this.times[0] ?? NaN
  }

  get endMs(): number {
    return this.times[this.times.length - 1] ?? NaN
  }
}

/**
 * Time-indexed states for one OEM, loaded from the API in aligned chunks.
 *
 * Positions between API samples use cubic Hermite interpolation with the sampled
 * velocities (≈ metre-level at 30 s steps in LEO), so the marker moves smoothly
 * whatever the display rate. All vectors are EME2000 km / km/s.
 */
export class SatelliteTrack {
  private readonly chunkMs: number
  private readonly stepS: number
  private readonly retryMs: number
  private readonly chunks = new Map<number, StateChunk>()
  private readonly pending = new Map<number, Promise<void>>()
  private readonly failedAt = new Map<number, number>()

  constructor(
    readonly summary: OemSummary,
    private readonly client: OemClient,
    options: SatelliteTrackOptions = {},
  ) {
    this.chunkMs = options.chunkMs ?? 3_600_000
    this.stepS = options.stepS ?? 30
    this.retryMs = options.retryMs ?? 5_000
  }

  get key(): string {
    return this.summary.key
  }

  /** Whether `timeMs` is within the OEM's coverage. */
  covers(timeMs: number): boolean {
    return timeMs >= this.summary.startMs && timeMs <= this.summary.endMs
  }

  /** Nearest time within the OEM's coverage. */
  clampTime(timeMs: number): number {
    return Math.min(Math.max(timeMs, this.summary.startMs), this.summary.endMs)
  }

  /** Clamp a span to the OEM's coverage; null if they don't overlap. */
  clampToCoverage(fromMs: number, toMs: number): [number, number] | null {
    const a = Math.max(fromMs, this.summary.startMs)
    const b = Math.min(toMs, this.summary.endMs)
    return a <= b ? [a, b] : null
  }

  /** Evaluate synchronously from loaded data. Returns false if not loaded / not covered. */
  evaluate(timeMs: number, outPos: Vector3, outVel?: Vector3): boolean {
    const chunk = this.chunkFor(timeMs)
    if (!chunk) return false
    const t = chunk.times
    // Interval [i, i+1] containing timeMs (binary search).
    let lo = 0
    let hi = t.length - 1
    if (hi === 0) {
      setVec(outPos, chunk.pos, 0)
      if (outVel) setVec(outVel, chunk.vel, 0)
      return true
    }
    while (hi - lo > 1) {
      const mid = (lo + hi) >> 1
      if (t[mid]! <= timeMs) lo = mid
      else hi = mid
    }
    hermite(chunk, lo, hi, timeMs, outPos, outVel)
    return true
  }

  /**
   * Orbital period estimated from the state at `timeMs` (vis-viva). Null if the
   * state isn't loaded or the orbit isn't bound.
   */
  periodMs(timeMs: number): number | null {
    if (!this.evaluate(timeMs, _p, _v)) return null
    return periodMs(_p, _v)
  }

  /** Load every chunk overlapping [fromMs, toMs] ∩ coverage. */
  load(fromMs: number, toMs: number): Promise<void> {
    const span = this.clampToCoverage(fromMs, toMs)
    if (!span) return Promise.resolve()
    const loads: Promise<void>[] = []
    for (let key = this.keyFor(span[0]); key <= span[1]; key += this.chunkMs) {
      loads.push(this.loadChunk(key))
    }
    return Promise.all(loads).then(() => undefined)
  }

  /** Whether every chunk overlapping [fromMs, toMs] ∩ coverage is loaded. */
  isLoaded(fromMs: number, toMs: number): boolean {
    const span = this.clampToCoverage(fromMs, toMs)
    if (!span) return true
    for (let key = this.keyFor(span[0]); key <= span[1]; key += this.chunkMs) {
      if (!this.chunks.has(key)) return false
    }
    return true
  }

  /**
   * Packed xyz positions along [fromMs, toMs] ∩ coverage from loaded samples, with
   * `throughMs` inserted exactly (so the path passes through the marker). Returns
   * null if any needed chunk isn't loaded yet.
   */
  path(fromMs: number, toMs: number, throughMs: number): Float32Array | null {
    const span = this.clampToCoverage(fromMs, toMs)
    if (!span || !this.isLoaded(span[0], span[1])) return null
    const [a, b] = span
    const pts: number[] = []
    let lastT = -Infinity
    const push = (tMs: number, x: number, y: number, z: number): void => {
      if (tMs <= lastT) return // chunks share boundary samples
      pts.push(x, y, z)
      lastT = tMs
    }
    const pushEval = (tMs: number): void => {
      if (this.evaluate(tMs, _p)) push(tMs, _p.x, _p.y, _p.z)
    }

    pushEval(a)
    let throughDone = throughMs < a || throughMs > b
    for (let key = this.keyFor(a); key <= b; key += this.chunkMs) {
      const c = this.chunks.get(key)
      if (!c) return null // isLoaded() checked above; unreachable unless evicted
      for (let i = 0; i < c.times.length; i++) {
        const tMs = c.times[i]!
        if (tMs <= a || tMs >= b) continue
        if (!throughDone && throughMs < tMs) {
          pushEval(throughMs)
          throughDone = true
        }
        push(tMs, c.pos[i * 3]!, c.pos[i * 3 + 1]!, c.pos[i * 3 + 2]!)
      }
    }
    if (!throughDone) pushEval(throughMs)
    pushEval(b)
    return Float32Array.from(pts)
  }

  private keyFor(timeMs: number): number {
    return Math.floor(timeMs / this.chunkMs) * this.chunkMs
  }

  private chunkFor(timeMs: number): StateChunk | null {
    if (!this.covers(timeMs)) return null
    const key = this.keyFor(timeMs)
    const c = this.chunks.get(key)
    if (c && timeMs >= c.startMs && timeMs <= c.endMs) return c
    // A time exactly on a chunk boundary may live in the previous chunk's last sample.
    const prev = this.chunks.get(key - this.chunkMs)
    if (prev && timeMs >= prev.startMs && timeMs <= prev.endMs) return prev
    return null
  }

  private loadChunk(key: number): Promise<void> {
    if (this.chunks.has(key)) return Promise.resolve()
    const pending = this.pending.get(key)
    if (pending) return pending
    const failed = this.failedAt.get(key)
    if (failed !== undefined && performance.now() - failed < this.retryMs) {
      return Promise.reject(new Error('OEM states unavailable (retrying shortly)'))
    }

    const promise = this.client
      .states(this.key, key, key + this.chunkMs, this.stepS)
      .then((data) => {
        if (data.count > 0) this.chunks.set(key, new StateChunk(data))
        this.failedAt.delete(key)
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

const _p = new Vector3()
const _v = new Vector3()

function setVec(out: Vector3, arr: Float64Array, i: number): void {
  out.set(arr[i * 3]!, arr[i * 3 + 1]!, arr[i * 3 + 2])
}

/** Cubic Hermite between samples i and j using position + velocity. */
function hermite(
  c: StateChunk,
  i: number,
  j: number,
  timeMs: number,
  outPos: Vector3,
  outVel?: Vector3,
): void {
  const t0 = c.times[i]!
  const h = (c.times[j]! - t0) / 1000 // seconds
  const s = h > 0 ? (timeMs - t0) / 1000 / h : 0
  const s2 = s * s
  const s3 = s2 * s
  const h00 = 2 * s3 - 3 * s2 + 1
  const h10 = s3 - 2 * s2 + s
  const h01 = -2 * s3 + 3 * s2
  const h11 = s3 - s2
  // Derivatives w.r.t. s, divided by h for d/dt.
  const d00 = (6 * s2 - 6 * s) / h
  const d10 = 3 * s2 - 4 * s + 1
  const d01 = (-6 * s2 + 6 * s) / h
  const d11 = 3 * s2 - 2 * s

  const P = c.pos
  const V = c.vel
  const a = i * 3
  const b = j * 3
  outPos.set(
    h00 * P[a]! + h10 * h * V[a]! + h01 * P[b]! + h11 * h * V[b]!,
    h00 * P[a + 1]! + h10 * h * V[a + 1]! + h01 * P[b + 1]! + h11 * h * V[b + 1]!,
    h00 * P[a + 2]! + h10 * h * V[a + 2]! + h01 * P[b + 2]! + h11 * h * V[b + 2]!,
  )
  if (outVel && h > 0) {
    outVel.set(
      d00 * P[a]! + d10 * V[a]! + d01 * P[b]! + d11 * V[b]!,
      d00 * P[a + 1]! + d10 * V[a + 1]! + d01 * P[b + 1]! + d11 * V[b + 1]!,
      d00 * P[a + 2]! + d10 * V[a + 2]! + d01 * P[b + 2]! + d11 * V[b + 2]!,
    )
  }
}
