import { cdf, percentile, type ImageStats } from './image-stats'
import type { RasterImage } from './raster'

/*
 * Display stretch: raw value x → display value y in [0, 1].
 *
 *   v = clamp((x − black) / (white − black), 0, 1)     (uniforms, full precision)
 *   y = curve(v) ^ (1 / gamma)                         (1-D lookup table)
 *
 * The curve shape lives in a LUT so any transfer function — including a future
 * hand-drawn curve editor — is just a different table.
 */

export type CurveKind = 'linear' | 'sqrt' | 'log' | 'asinh' | 'equalize'

export interface StretchParams {
  /** Raw value mapped to display 0. */
  black: number
  /** Raw value mapped to display 1. */
  white: number
  curve: CurveKind
  /** Shape strength for log / asinh (larger = stronger lift of faint values). */
  strength: number
  /** Display gamma applied after the curve (1 = none, > 1 brightens mid-tones). */
  gamma: number
}

export const LUT_SIZE = 1024

export type AutoStretchPreset = 'minmax' | 'p99.5' | 'p98' | 'nominal'

export const AUTO_STRETCH_PRESETS: { id: AutoStretchPreset; label: string }[] = [
  { id: 'minmax', label: 'Min / max' },
  { id: 'p99.5', label: '0.5 – 99.5 %' },
  { id: 'p98', label: '1 – 99 %' },
  { id: 'nominal', label: 'Full range' },
]

export function defaultStretch(img: RasterImage, stats: ImageStats): StretchParams {
  return { ...autoStretch(img, stats, 'minmax'), curve: 'linear', strength: 10, gamma: 1 }
}

/** Black / white points for a preset, from the combined histogram. */
export function autoStretch(
  img: RasterImage,
  stats: ImageStats,
  preset: AutoStretchPreset,
): { black: number; white: number } {
  const s = stats.combined
  let black: number
  let white: number
  switch (preset) {
    case 'minmax':
      ;[black, white] = [s.min, s.max]
      break
    case 'p99.5':
      ;[black, white] = [percentile(s, 0.005), percentile(s, 0.995)]
      break
    case 'p98':
      ;[black, white] = [percentile(s, 0.01), percentile(s, 0.99)]
      break
    case 'nominal':
      ;[black, white] = img.nominalRange
      break
  }
  if (!(white > black)) white = black + (s.binWidth || 1)
  return { black: tidyValue(img, black), white: tidyValue(img, white) }
}

/**
 * Round a black / white value to something readable at the data's precision:
 * hundredths for integer samples (percentiles interpolate within a level), six
 * significant digits for float data.
 */
export function tidyValue(img: RasterImage, v: number): number {
  if (!Number.isFinite(v)) return v
  if (!(img.data instanceof Float32Array)) return Math.round(v * 100) / 100
  return Number(v.toPrecision(6))
}

/**
 * Build the curve LUT: LUT[i] = display value for normalised input i / (N − 1).
 * `stats` is needed for 'equalize' (uses the combined CDF between black and white).
 */
export function buildCurveLut(
  p: StretchParams,
  stats: ImageStats | null,
  out = new Float32Array(LUT_SIZE),
): Float32Array {
  const n = out.length
  const k = Math.max(p.strength, 1e-6)
  const invGamma = 1 / Math.max(p.gamma, 1e-6)

  let c0 = 0
  let cSpan = 1
  if (p.curve === 'equalize' && stats) {
    c0 = cdf(stats.combined, p.black)
    cSpan = cdf(stats.combined, p.white) - c0 || 1
  }

  for (let i = 0; i < n; i++) {
    const v = i / (n - 1)
    let y: number
    switch (p.curve) {
      case 'linear':
        y = v
        break
      case 'sqrt':
        y = Math.sqrt(v)
        break
      case 'log':
        y = Math.log1p(k * v) / Math.log1p(k)
        break
      case 'asinh':
        y = Math.asinh(k * v) / Math.asinh(k)
        break
      case 'equalize': {
        if (!stats) {
          y = v
          break
        }
        const x = p.black + v * (p.white - p.black)
        y = (cdf(stats.combined, x) - c0) / cSpan
        break
      }
    }
    out[i] = Math.pow(Math.min(Math.max(y, 0), 1), invGamma)
  }
  return out
}
