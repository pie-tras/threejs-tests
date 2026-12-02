/*
 * Client for the image endpoints of the API (anise-util in this repo).
 *
 * The server decodes uploaded images (incl. 16-bit and float, which browsers
 * can't), computes their statistics once, and serves:
 *   - stats in exactly the `ImageStats` shape (same binning as image-stats.ts), so
 *     the frontend uses them interchangeably with locally computed ones;
 *   - raw samples (little-endian, interleaved, row 0 = top), gzip on the wire.
 */
import type { ChannelStats, ImageStats } from './image-stats'
import type { RasterImage } from './raster'

export type SampleType = 'u8' | 'u16' | 'f32'

export interface ImageSummary {
  key: string
  name: string
  format: string
  width: number
  height: number
  channels: 1 | 3
  sampleType: SampleType
  nominalRange: [number, number]
  encodedBytes: number
  /** Server-side timings for the one-off decode and statistics. */
  decodeMs: number
  statsMs: number
}

/** JSON can't carry NaN / ±Infinity; the server sends null (e.g. no finite samples). */
type Wire<T> = { [K in keyof T]: T[K] extends number ? number | null : T[K] }
interface WireChannel extends Omit<Wire<ChannelStats>, 'histogram'> {
  histogram: number[]
}

export class ImageClient {
  constructor(private readonly baseUrl: string) {}

  /** Upload (or replace) an encoded image (PNG / JPEG / TIFF) under `key`. */
  upload(key: string, file: Blob, name?: string): Promise<ImageSummary> {
    const q = name ? `?name=${encodeURIComponent(name)}` : ''
    return this.json(`/image/${encodeURIComponent(key)}${q}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/octet-stream' },
      body: file,
    })
  }

  list(): Promise<ImageSummary[]> {
    return this.json('/image')
  }

  summary(key: string): Promise<ImageSummary> {
    return this.json(`/image/${encodeURIComponent(key)}`)
  }

  async remove(key: string): Promise<void> {
    await this.json(`/image/${encodeURIComponent(key)}`, { method: 'DELETE' })
  }

  async stats(key: string): Promise<ImageStats> {
    const w = await this.json<{ channels: WireChannel[]; combined: WireChannel }>(
      `/image/${encodeURIComponent(key)}/stats`,
    )
    return { channels: w.channels.map(fromWire), combined: fromWire(w.combined) }
  }

  /** Raw samples as a RasterImage (full bit depth, no browser decoding). */
  async data(summary: ImageSummary, signal?: AbortSignal): Promise<RasterImage> {
    const res = await fetch(this.url(`/image/${encodeURIComponent(summary.key)}/data`), { signal })
    if (!res.ok) throw new Error(`image data request failed (${res.status})`)
    const buf = await res.arrayBuffer() // gzip is undone by the browser
    const expected = summary.width * summary.height * summary.channels
    const data = toTypedArray(buf, summary.sampleType)
    if (data.length !== expected) {
      throw new Error(`image data has ${data.length} samples, expected ${expected}`)
    }
    return {
      name: summary.name,
      width: summary.width,
      height: summary.height,
      channels: summary.channels,
      data,
      nominalRange: summary.nominalRange,
    }
  }

  private url(path: string): string {
    return `${this.baseUrl.replace(/\/$/, '')}${path}`
  }

  private async json<T>(path: string, init?: RequestInit): Promise<T> {
    const res = await fetch(this.url(path), init)
    const body = await res.json().catch(() => null)
    if (!res.ok) {
      throw new Error(body && typeof body.error === 'string' ? body.error : res.statusText)
    }
    return body as T
  }
}

const LITTLE_ENDIAN = new Uint8Array(new Uint16Array([1]).buffer)[0] === 1

function toTypedArray(buf: ArrayBuffer, type: SampleType): RasterImage['data'] {
  if (type === 'u8') return new Uint8Array(buf)
  // Typed arrays use platform byte order; every mainstream browser is little-endian,
  // but convert explicitly rather than silently misreading on a big-endian host.
  if (LITTLE_ENDIAN) return type === 'u16' ? new Uint16Array(buf) : new Float32Array(buf)
  const view = new DataView(buf)
  if (type === 'u16') {
    return Uint16Array.from({ length: buf.byteLength / 2 }, (_, i) => view.getUint16(i * 2, true))
  }
  return Float32Array.from({ length: buf.byteLength / 4 }, (_, i) => view.getFloat32(i * 4, true))
}

function fromWire(w: WireChannel): ChannelStats {
  const num = (v: number | null) => (v === null ? NaN : v)
  return {
    min: w.min === null ? Infinity : w.min,
    max: w.max === null ? -Infinity : w.max,
    mean: num(w.mean),
    std: num(w.std),
    count: num(w.count),
    histogram: Uint32Array.from(w.histogram),
    histMin: num(w.histMin),
    binWidth: num(w.binWidth),
  }
}
