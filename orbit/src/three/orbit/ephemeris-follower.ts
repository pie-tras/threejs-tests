import { createEphemerisState, type EphemerisCache, type EphemerisState } from './ephemeris'

export type EphemerisStatus =
  | { state: 'idle' }
  | { state: 'loading' }
  | { state: 'ready'; earthFrame: string; moonFrame: string }
  | { state: 'error'; message: string }

/** Anything that can report the current simulation time (UTC Unix ms). */
export interface TimeSource {
  now(): number
}

/**
 * Follows a displayed time through a (shared) EphemerisCache for one view.
 *
 * `setTime` evaluates immediately when the data is loaded and calls `onApply`;
 * otherwise it loads the chunk and applies when it lands (latest time wins). It
 * prefetches the next chunk at most once per second and reports availability
 * changes through `onStatus`.
 */
export class EphemerisFollower {
  readonly state: EphemerisState = createEphemerisState()
  private status: EphemerisStatus = { state: 'idle' }
  private timeMs = NaN
  private prefetchSecond = NaN
  private disposed = false

  constructor(
    private readonly cache: EphemerisCache,
    private readonly onApply: (state: EphemerisState) => void,
    private readonly onStatus?: ((status: EphemerisStatus) => void) | undefined,
  ) {}

  /** True once `state` holds data for some time. */
  get ready(): boolean {
    return Number.isFinite(this.state.timeMs)
  }

  setTime(timeMs: number): void {
    this.timeMs = timeMs
    if (this.disposed) return
    const cache = this.cache

    if (cache.evaluate(timeMs, this.state)) {
      this.apply()
      // Already loaded; this only triggers next-chunk prefetch, so once per second
      // is plenty even when called every frame.
      const second = Math.floor(timeMs / 1000)
      if (second !== this.prefetchSecond) {
        this.prefetchSecond = second
        cache.load(timeMs).catch(() => {
          // Prefetch only; a real failure surfaces when the chunk is needed.
        })
      }
      return
    }

    if (this.status.state !== 'error' && this.status.state !== 'loading') {
      this.setStatus({ state: 'loading' })
    }
    cache.load(timeMs).then(
      () => {
        if (this.disposed) return
        if (cache.evaluate(this.timeMs, this.state)) this.apply()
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

  dispose(): void {
    this.disposed = true
  }

  private apply(): void {
    const s = this.state
    this.onApply(s)
    const st = this.status
    if (st.state !== 'ready' || st.earthFrame !== s.earthFrame || st.moonFrame !== s.moonFrame) {
      this.setStatus({ state: 'ready', earthFrame: s.earthFrame, moonFrame: s.moonFrame })
    }
  }

  private setStatus(status: EphemerisStatus): void {
    this.status = status
    this.onStatus?.(status)
  }
}
