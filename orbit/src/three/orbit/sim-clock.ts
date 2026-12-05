/**
 * Simulation clock in UTC Unix milliseconds.
 *
 *   sim(t) = anchorSim + (wallNow - anchorWall) * rate     (while playing)
 *
 * `onTick` listeners fire on whole simulation seconds, scheduled against the wall
 * clock so a 1x clock in live mode changes second at the same instant as the
 * system clock (not drifting setInterval steps). At high rates ticks are capped to
 * roughly one per animation frame and carry the current whole second.
 *
 * Framework-agnostic: hosts subscribe and mirror the time into their own state.
 */
export type TickListener = (timeMs: number) => void

export interface SimClockOptions {
  /** Start time (UTC ms). Default: now. */
  timeMs?: number
  rate?: number
  playing?: boolean
}

const MIN_TICK_INTERVAL_MS = 16

export class SimClock {
  private anchorSim: number
  private anchorWall: number
  private _rate: number
  private _playing: boolean
  private readonly listeners = new Set<TickListener>()
  private timer: ReturnType<typeof setTimeout> | null = null
  private lastEmittedSecond = NaN

  constructor(options: SimClockOptions = {}) {
    this.anchorWall = Date.now()
    this.anchorSim = options.timeMs ?? this.anchorWall
    this._rate = options.rate ?? 1
    this._playing = options.playing ?? true
  }

  /** Current simulation time, UTC ms (sub-second precision). */
  now(): number {
    if (!this._playing) return this.anchorSim
    return this.anchorSim + (Date.now() - this.anchorWall) * this._rate
  }

  /** Current simulation time truncated to the whole second. */
  nowSecond(): number {
    return Math.floor(this.now() / 1000) * 1000
  }

  get rate(): number {
    return this._rate
  }

  get playing(): boolean {
    return this._playing
  }

  /** True when running at 1x and showing the system clock's time. */
  get live(): boolean {
    return this._playing && this._rate === 1 && Math.abs(this.now() - Date.now()) < 500
  }

  /** Jump to a time. Keeps play state and rate. */
  set(timeMs: number): void {
    this.reanchor(timeMs)
  }

  /** Jump back to the system clock at 1x and play. */
  goLive(): void {
    this._rate = 1
    this._playing = true
    this.reanchor(Date.now())
  }

  setRate(rate: number): void {
    this.reanchor(this.now())
    this._rate = rate
    this.reschedule()
  }

  play(): void {
    if (this._playing) return
    this.anchorWall = Date.now() // resume from where it was paused
    this._playing = true
    this.reschedule()
  }

  pause(): void {
    if (!this._playing) return
    this.anchorSim = this.now()
    this._playing = false
    this.reschedule()
  }

  /** Subscribe to whole-second ticks. Called immediately with the current second. */
  onTick(listener: TickListener): () => void {
    this.listeners.add(listener)
    listener(this.nowSecond())
    this.reschedule()
    return () => {
      this.listeners.delete(listener)
      if (this.listeners.size === 0) this.clearTimer()
    }
  }

  dispose(): void {
    this.listeners.clear()
    this.clearTimer()
  }

  private reanchor(timeMs: number): void {
    this.anchorSim = timeMs
    this.anchorWall = Date.now()
    this.emit(true)
    this.reschedule()
  }

  private emit(force = false): void {
    const second = this.nowSecond()
    if (!force && second === this.lastEmittedSecond) return
    this.lastEmittedSecond = second
    this.listeners.forEach((l) => l(second))
  }

  private clearTimer(): void {
    if (this.timer !== null) clearTimeout(this.timer)
    this.timer = null
  }

  private reschedule(): void {
    this.clearTimer()
    if (!this._playing || this._rate <= 0 || this.listeners.size === 0) return
    // Wall-clock time until the next whole simulation second.
    const sim = this.now()
    const untilNextSecond = (1000 - (((sim % 1000) + 1000) % 1000)) / this._rate
    // At 1x land on the boundary itself; faster rates are capped to ~frame cadence.
    const delay = Math.max(untilNextSecond, this._rate > 1 ? MIN_TICK_INTERVAL_MS : 1)
    this.timer = setTimeout(this.onTimer, delay)
  }

  private readonly onTimer = (): void => {
    this.timer = null
    // Timers never fire early by spec, but Date.now() can lag performance timers by
    // a millisecond; emit() ignores a repeat second and reschedule() re-targets.
    this.emit()
    this.reschedule()
  }
}
