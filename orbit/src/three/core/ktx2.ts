import {
  LinearSRGBColorSpace,
  SRGBColorSpace,
  type ColorSpace,
  type CompressedTexture,
  type WebGLRenderer,
} from 'three'
import { KTX2Loader } from 'three/addons/loaders/KTX2Loader.js'

/**
 * KTX2 (Basis Universal) textures: they stay compressed on the GPU and transcode to
 * whatever the device supports (BC7 / BC6H on desktop, ASTC / ETC on mobile).
 *
 * The transcoder (`basis_transcoder.js` + `.wasm`) is served from
 * `<assetBase>basis/` (copied from three: `npm run sync:basis`). Workers run from a
 * blob URL and compile WebAssembly, which COSMOS's CSP allows ('wasm-unsafe-eval',
 * blob:).
 *
 * KTX2 images are stored top row first and can't be flipped on upload, so in
 * three's UV convention (v = 0 at the bottom) they come out upside down: sample them
 * at (u, 1 − v) in custom shaders.
 */
export interface Ktx2Options {
  /** Override the colour space read from the file (sRGB for colour maps, linear for data). */
  colorSpace?: ColorSpace | undefined
  /** Max anisotropic filtering, e.g. `renderer.capabilities.getMaxAnisotropy()`. */
  anisotropy?: number | undefined
}

/**
 * One KTX2Loader (and its transcoder workers) shared by every view: three warns
 * against several active loaders. Format support is detected with the first
 * renderer; views run on the same GPU, so it holds for the others.
 */
let shared: { loader: KTX2Loader; users: number; path: string } | null = null

export class Ktx2TextureLoader {
  private disposed = false

  constructor(renderer: WebGLRenderer, transcoderUrl: string) {
    const path = transcoderUrl.endsWith('/') ? transcoderUrl : `${transcoderUrl}/`
    if (!shared) {
      const loader = new KTX2Loader()
        .setTranscoderPath(path)
        .setWorkerLimit(2)
        .detectSupport(renderer)
      shared = { loader, users: 0, path }
    } else if (shared.path !== path) {
      console.warn(
        `[Ktx2TextureLoader] transcoder path ${path} ignored; already using ${shared.path}`,
      )
    }
    shared.users++
  }

  async load(url: string, options: Ktx2Options = {}): Promise<CompressedTexture> {
    if (!shared || this.disposed) throw new Error('Ktx2TextureLoader used after dispose()')
    const texture = await shared.loader.loadAsync(url)
    if (options.colorSpace !== undefined) texture.colorSpace = options.colorSpace
    if (options.anisotropy !== undefined) texture.anisotropy = options.anisotropy
    texture.needsUpdate = true
    return texture
  }

  dispose(): void {
    if (this.disposed || !shared) return
    this.disposed = true
    if (--shared.users === 0) {
      shared.loader.dispose()
      shared = null
    }
  }
}

/** `base` + `path`, with exactly one slash between. */
export function joinUrl(base: string, path: string): string {
  return base.endsWith('/') ? base + path : `${base}/${path}`
}

export const COLOR = SRGBColorSpace
export const DATA = LinearSRGBColorSpace
