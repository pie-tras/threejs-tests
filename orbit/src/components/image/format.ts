import type { RasterImage } from '../../three/image/raster'

/** Number display: integers for integer data, 4 significant digits otherwise. */
export function formatSample(v: number): string {
  if (!Number.isFinite(v)) return '—'
  if (Number.isInteger(v)) return v.toFixed(0)
  return Math.abs(v) >= 1000 ? v.toFixed(1) : v.toPrecision(4)
}

/** Round a black / white level to something readable at the data's precision. */
export function tidyLevel(img: RasterImage, v: number): number {
  if (!Number.isFinite(v)) return v
  if (!(img.data instanceof Float32Array)) return Math.round(v * 100) / 100
  return Number(v.toPrecision(6))
}

export function channelNames(img: RasterImage): string[] {
  return img.channels === 1 ? ['Mono'] : ['Red', 'Green', 'Blue']
}

export function sampleType(img: RasterImage): string {
  const d = img.data
  return d instanceof Uint8Array ? '8-bit' : d instanceof Uint16Array ? '16-bit' : 'float32'
}
