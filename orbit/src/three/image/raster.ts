/*
 * Raster images in raw sample units.
 *
 * Everything downstream (statistics, stretch, pixel readout) works in the image's
 * own units — 0..255 for 8-bit, 0..65535 for 16-bit, physical values for float —
 * so higher bit-depth sources (FITS, 16-bit PNG/TIFF) can be added as loaders
 * without touching the view.
 */

export type RasterData = Uint8Array | Uint16Array | Float32Array

export interface RasterImage {
  name: string
  width: number
  height: number
  /** 1 = mono, 3 = RGB. Samples are interleaved, row-major, row 0 = top. */
  channels: 1 | 3
  data: RasterData
  /** Nominal range of the sample type, e.g. [0, 255] for 8-bit; data range for float. */
  nominalRange: readonly [number, number]
}

/** Sample index of channel `c` at pixel (x, y), row 0 = top. */
export function sampleIndex(img: RasterImage, x: number, y: number, c = 0): number {
  return (y * img.width + x) * img.channels + c
}

/**
 * Decode a browser-supported image (PNG, JPEG, WebP, …) into raw 8-bit samples.
 * Colour management and alpha premultiplication are disabled so values are the
 * file's own. Images whose R, G and B are identical everywhere become mono.
 */
export async function loadRasterImage(source: Blob | string, name?: string): Promise<RasterImage> {
  const blob =
    typeof source === 'string'
      ? await fetch(source).then((r) => {
          if (!r.ok) throw new Error(`could not load ${source} (${r.status})`)
          return r.blob()
        })
      : source
  const bitmap = await createImageBitmap(blob, {
    colorSpaceConversion: 'none',
    premultiplyAlpha: 'none',
  })
  const { width, height } = bitmap
  const ctx = createContext2d(width, height)
  ctx.drawImage(bitmap, 0, 0)
  bitmap.close()
  const rgba = ctx.getImageData(0, 0, width, height).data

  const pixels = width * height
  let mono = true
  for (let i = 0; i < rgba.length; i += 4) {
    if (rgba[i] !== rgba[i + 1] || rgba[i] !== rgba[i + 2]) {
      mono = false
      break
    }
  }
  const channels = mono ? 1 : 3
  const data = new Uint8Array(pixels * channels)
  if (mono) {
    for (let p = 0; p < pixels; p++) data[p] = rgba[p * 4]!
  } else {
    for (let p = 0; p < pixels; p++) {
      data[p * 3] = rgba[p * 4]!
      data[p * 3 + 1] = rgba[p * 4 + 1]!
      data[p * 3 + 2] = rgba[p * 4 + 2]!
    }
  }

  return {
    name: name ?? (typeof source === 'string' ? (source.split('/').at(-1) ?? source) : 'image'),
    width,
    height,
    channels,
    data,
    nominalRange: [0, 255],
  }
}

function createContext2d(
  width: number,
  height: number,
): OffscreenCanvasRenderingContext2D | CanvasRenderingContext2D {
  if (typeof OffscreenCanvas !== 'undefined') {
    const ctx = new OffscreenCanvas(width, height).getContext('2d', { willReadFrequently: true })
    if (ctx) return ctx
  }
  const canvas = document.createElement('canvas')
  canvas.width = width
  canvas.height = height
  const ctx = canvas.getContext('2d', { willReadFrequently: true })
  if (!ctx) throw new Error('2D canvas unavailable for image decoding')
  return ctx
}
