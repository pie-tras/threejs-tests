import type { RasterImage } from './raster'

export interface ChannelStats {
  min: number
  max: number
  mean: number
  std: number
  /** Finite samples (NaN / ±Inf excluded). */
  count: number
  /** Counts per bin; bin i covers [histMin + i·binWidth, histMin + (i+1)·binWidth). */
  histogram: Uint32Array
  histMin: number
  binWidth: number
}

export interface ImageStats {
  /** One entry per image channel (R, G, B or a single mono channel). */
  channels: ChannelStats[]
  /** Histogram of all channels combined (≈ luminance shape), used by auto-stretch / equalize. */
  combined: ChannelStats
}

/** Bins for float data (integer data gets one bin per value, up to MAX_INT_BINS). */
const FLOAT_BINS = 1024
const MAX_INT_BINS = 4096

/**
 * Per-channel statistics and histograms in raw sample units. One pass for
 * min/max/mean/std, one for the histogram. (~50 ms for a 3600×1800 RGB image;
 * move to a worker if very large images make the UI stutter.)
 */
export function computeImageStats(img: RasterImage): ImageStats {
  const { data, channels } = img
  const isInt = !(data instanceof Float32Array)

  const channelStats: ChannelStats[] = []
  for (let c = 0; c < channels; c++) {
    let min = Infinity
    let max = -Infinity
    let sum = 0
    let sumSq = 0
    let count = 0
    for (let i = c; i < data.length; i += channels) {
      const v = data[i]!
      if (!Number.isFinite(v)) continue
      if (v < min) min = v
      if (v > max) max = v
      sum += v
      sumSq += v * v
      count++
    }
    const mean = count > 0 ? sum / count : NaN
    const std = count > 0 ? Math.sqrt(Math.max(sumSq / count - mean * mean, 0)) : NaN
    channelStats.push({ min, max, mean, std, count, ...emptyHistogram(min, max, isInt) })
  }

  // Shared bins across channels so they can be overlaid and combined.
  const gMin = Math.min(...channelStats.map((s) => s.min))
  const gMax = Math.max(...channelStats.map((s) => s.max))
  const shared = emptyHistogram(gMin, gMax, isInt)
  for (let c = 0; c < channels; c++) {
    const s = channelStats[c]!
    s.histogram = new Uint32Array(shared.histogram.length)
    s.histMin = shared.histMin
    s.binWidth = shared.binWidth
    fillHistogram(data, c, channels, s)
  }

  const combinedHist = new Uint32Array(shared.histogram.length)
  for (const s of channelStats) {
    for (let i = 0; i < combinedHist.length; i++) combinedHist[i]! += s.histogram[i]!
  }
  const total = channelStats.reduce((n, s) => n + s.count, 0)
  const denom = total > 0 ? total : 1
  const mean = channelStats.reduce((m, s) => m + s.mean * s.count, 0) / denom
  const variance =
    channelStats.reduce((v, s) => v + s.count * (s.std * s.std + (s.mean - mean) ** 2), 0) / denom
  return {
    channels: channelStats,
    combined: {
      min: gMin,
      max: gMax,
      mean,
      std: Math.sqrt(variance),
      count: total,
      histogram: combinedHist,
      histMin: shared.histMin,
      binWidth: shared.binWidth,
    },
  }
}

/**
 * Value below which fraction `p` (0..1) of the samples fall, from the histogram
 * (linear within a bin; exact per value for 8-bit data).
 */
export function percentile(s: ChannelStats, p: number): number {
  if (s.count === 0) return NaN
  const target = Math.min(Math.max(p, 0), 1) * s.count
  let acc = 0
  const h = s.histogram
  for (let i = 0; i < h.length; i++) {
    const n = h[i]!
    if (acc + n >= target && n > 0) {
      const f = (target - acc) / n
      return Math.min(Math.max(s.histMin + (i + f) * s.binWidth, s.min), s.max)
    }
    acc += n
  }
  return s.max
}

/** Fraction of samples ≤ value (the empirical CDF), linear within a bin. */
export function cdf(s: ChannelStats, value: number): number {
  if (s.count === 0) return 0
  const x = (value - s.histMin) / s.binWidth
  if (x <= 0) return 0
  const h = s.histogram
  if (x >= h.length) return 1
  const i = Math.floor(x)
  let acc = 0
  for (let k = 0; k < i; k++) acc += h[k]!
  return (acc + h[i]! * (x - i)) / s.count
}

function emptyHistogram(
  min: number,
  max: number,
  isInt: boolean,
): Pick<ChannelStats, 'histogram' | 'histMin' | 'binWidth'> {
  if (!Number.isFinite(min) || !Number.isFinite(max)) {
    return { histogram: new Uint32Array(1), histMin: 0, binWidth: 1 }
  }
  if (isInt) {
    // One bin per integer value when it fits; otherwise equal integer-width bins.
    const span = max - min + 1
    const binWidth = Math.max(1, Math.ceil(span / MAX_INT_BINS))
    return {
      histogram: new Uint32Array(Math.ceil(span / binWidth)),
      histMin: min,
      binWidth,
    }
  }
  const span = max > min ? max - min : 1
  return { histogram: new Uint32Array(FLOAT_BINS), histMin: min, binWidth: span / FLOAT_BINS }
}

function fillHistogram(data: ArrayLike<number>, c: number, stride: number, s: ChannelStats): void {
  const h = s.histogram
  const last = h.length - 1
  const inv = 1 / s.binWidth
  for (let i = c; i < data.length; i += stride) {
    const v = data[i]!
    if (!Number.isFinite(v)) continue
    const b = Math.floor((v - s.histMin) * inv)
    h[b < 0 ? 0 : b > last ? last : b]!++
  }
}
