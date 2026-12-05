import {
  DataTexture,
  FloatType,
  LinearFilter,
  LinearMipmapLinearFilter,
  Mesh,
  NearestFilter,
  OrthographicCamera,
  PlaneGeometry,
  RedFormat,
  RGBAFormat,
  ShaderMaterial,
  UnsignedByteType,
  Vector3,
  type IUniform,
  type Texture,
} from 'three'
import { MapControls } from 'three/addons/controls/MapControls.js'
import { SceneView, type SceneViewOptions } from '../core/scene-view'
import { computeImageStats, type ImageStats } from './image-stats'
import { sampleIndex, type RasterImage } from './raster'
import { buildCurveLut, LUT_SIZE, type StretchParams } from './stretch'

export interface PixelInfo {
  /** Pixel column / row (row 0 = top). */
  x: number
  y: number
  /** Raw sample values, one per channel. */
  values: number[]
}

export interface ImageViewOptions extends SceneViewOptions {
  /** Pixel under the pointer (null when off the image). */
  onHover?: ((pixel: PixelInfo | null) => void) | undefined
}

/** Most zoomed in: one image pixel spans this many CSS pixels. */
const MAX_ZOOM = 64
/** Fit leaves this fraction of the viewport as margin. */
const FIT_MARGIN = 0.98

/** Shader uniforms, typed (rather than `material.uniforms['name']` lookups). */
interface StretchUniforms {
  [name: string]: IUniform
  uImage: IUniform<Texture | null>
  uLut: IUniform<Texture>
  uRawScale: IUniform<number>
  uBlack: IUniform<number>
  uInvRange: IUniform<number>
  uMono: IUniform<boolean>
}

const VERTEX = /* glsl */ `
  varying vec2 vUv;
  void main() {
    vUv = uv;
    gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
  }
`

/*
 * Raw sample → display. Sampling: data rows are stored top-first, so v is flipped.
 * 8-bit textures are normalised by the GPU; uRawScale restores raw units.
 * The curve LUT is a float texture read with texelFetch and interpolated by hand,
 * so no float-filtering extension is needed. No colour-space conversion is applied:
 * the stretch defines the displayed value directly.
 */
const FRAGMENT = /* glsl */ `
  uniform sampler2D uImage;
  uniform sampler2D uLut;
  uniform float uRawScale;
  uniform float uBlack;
  uniform float uInvRange;
  uniform bool uMono;
  varying vec2 vUv;

  float curve(float v) {
    if (!(v == v)) return 0.0; // NaN
    float x = clamp(v, 0.0, 1.0) * float(${LUT_SIZE - 1});
    int i = int(floor(x));
    int j = min(i + 1, ${LUT_SIZE - 1});
    return mix(texelFetch(uLut, ivec2(i, 0), 0).r, texelFetch(uLut, ivec2(j, 0), 0).r, x - float(i));
  }

  void main() {
    vec4 s = texture2D(uImage, vec2(vUv.x, 1.0 - vUv.y)) * uRawScale;
    vec3 v = ((uMono ? vec3(s.r) : s.rgb) - uBlack) * uInvRange;
    gl_FragColor = vec4(curve(v.r), curve(v.g), curve(v.b), 1.0);
  }
`

/**
 * Image viewer scene: a raster image on a quad under an orthographic camera.
 *
 *   - Pan (drag) and zoom-to-cursor (wheel / pinch); double-click fits.
 *   - Stays fitted through resizes until the user pans / zooms (then the view keeps
 *     its scale and centre — 1 world unit = 1 image pixel, see Viewport).
 *   - Display stretch on the GPU (black / white points + curve LUT), statistics on
 *     the CPU in raw units (`stats`), pixel readout via `onHover`.
 */
export class ImageView extends SceneView<OrthographicCamera> {
  readonly controls: MapControls
  private readonly material: ShaderMaterial
  private readonly uniforms: StretchUniforms
  private readonly quad: Mesh<PlaneGeometry, ShaderMaterial>
  private readonly lutData = new Float32Array(LUT_SIZE)
  private readonly lutTexture: DataTexture
  private imageTexture: Texture | null = null
  private _image: RasterImage | null = null
  private _stats: ImageStats | null = null
  private stretch: StretchParams | null = null
  private autoFit = true

  constructor(container: HTMLElement, options: ImageViewOptions = {}) {
    super(container, new OrthographicCamera(-1, 1, 1, -1, 0.1, 1000), {
      background: 0x101010,
      ...options,
    })
    this.camera.position.set(0, 0, 100)

    this.lutTexture = new DataTexture(this.lutData, LUT_SIZE, 1, RedFormat, FloatType)
    this.lutTexture.needsUpdate = true
    this.uniforms = {
      uImage: { value: null },
      uLut: { value: this.lutTexture },
      uRawScale: { value: 1 },
      uBlack: { value: 0 },
      uInvRange: { value: 1 },
      uMono: { value: true },
    }
    this.material = new ShaderMaterial({
      vertexShader: VERTEX,
      fragmentShader: FRAGMENT,
      uniforms: this.uniforms,
      depthTest: false,
      depthWrite: false,
    })
    this.quad = new Mesh(new PlaneGeometry(1, 1), this.material)
    this.quad.visible = false
    this.scene.add(this.quad)
    this.onDispose(() => {
      this.imageTexture?.dispose()
      this.lutTexture.dispose()
    })

    this.controls = new MapControls(this.camera, this.viewport.canvas)
    Object.assign(this.controls, {
      enableRotate: false,
      screenSpacePanning: true,
      zoomToCursor: true,
      enableDamping: true,
      dampingFactor: 0.25,
      zoomSpeed: 1.4,
      maxZoom: MAX_ZOOM,
    })
    this.bindControls(this.controls)
    // Any user pan / zoom ends auto-fit; double-click restores it.
    const stopAutoFit = (): void => {
      this.autoFit = false
    }
    this.controls.addEventListener('start', stopAutoFit)
    this.onDispose(() => this.controls.removeEventListener('start', stopAutoFit))
    this.listen('dblclick', () => this.fit())
    this.onDispose(
      this.viewport.onResize(() => {
        if (this.autoFit) this.fit()
      }),
    )

    const onHover = options.onHover
    if (onHover) {
      this.listen('pointermove', (e) => onHover(this.pickPixel(e.clientX, e.clientY)))
      this.listen('pointerleave', () => onHover(null))
    }
  }

  get image(): RasterImage | null {
    return this._image
  }

  /** Statistics of the current image (raw units), computed on `setImage`. */
  get stats(): ImageStats | null {
    return this._stats
  }

  /**
   * Show an image (null clears). Pass `stats` when already computed (e.g. shared by
   * several views of one image); otherwise they are computed here. Returns them.
   * The caller should then `setStretch` (e.g. from `defaultStretch`). Throws if the
   * image exceeds the GPU's maximum texture size.
   */
  setImage(img: RasterImage | null, stats?: ImageStats): ImageStats | null {
    this.imageTexture?.dispose()
    this.imageTexture = null
    this._image = img
    this._stats = null
    this.quad.visible = false
    if (!img) {
      this.requestRender()
      return null
    }

    const max = this.viewport.renderer.capabilities.maxTextureSize
    if (img.width > max || img.height > max) {
      this._image = null
      throw new Error(`image ${img.width}×${img.height} exceeds the GPU texture limit (${max})`)
    }

    this._stats = stats ?? computeImageStats(img)
    this.imageTexture = this.createTexture(img)
    const u = this.uniforms
    u.uImage.value = this.imageTexture
    u.uRawScale.value = img.data instanceof Uint8Array ? 255 : 1
    u.uMono.value = img.channels === 1
    this.quad.scale.set(img.width, img.height, 1)
    this.quad.visible = true
    if (this.stretch) this.setStretch(this.stretch) // equalize depends on stats
    this.fit()
    return this._stats
  }

  setStretch(params: StretchParams): void {
    this.stretch = { ...params }
    const range = params.white - params.black
    const u = this.uniforms
    u.uBlack.value = params.black
    u.uInvRange.value = range !== 0 ? 1 / range : 0
    buildCurveLut(params, this._stats, this.lutData)
    this.lutTexture.needsUpdate = true
    this.requestRender()
  }

  /** Fit the whole image in the viewport, centred, and keep it fitted on resize. */
  fit(): void {
    this.autoFit = true
    const img = this._image
    const { width, height } = this.viewport.size
    if (!img || width <= 0 || height <= 0) return
    const zoom = Math.min(width / img.width, height / img.height) * FIT_MARGIN
    this.controls.minZoom = Math.min(zoom, 1) / 4
    this.camera.zoom = zoom
    this.camera.position.set(0, 0, 100)
    this.controls.target.set(0, 0, 0)
    this.camera.updateProjectionMatrix()
    this.controls.update()
    this.requestRender()
  }

  /** Image pixel under a client (CSS) coordinate, or null if off the image. */
  pickPixel(clientX: number, clientY: number): PixelInfo | null {
    const img = this._image
    if (!img) return null
    const rect = this.viewport.canvas.getBoundingClientRect()
    if (rect.width === 0 || rect.height === 0) return null
    _ndc
      .set(
        ((clientX - rect.left) / rect.width) * 2 - 1,
        -((clientY - rect.top) / rect.height) * 2 + 1,
        0,
      )
      .unproject(this.camera)
    // Quad is centred on the origin, y up; image row 0 is at the top.
    const x = Math.floor(_ndc.x + img.width / 2)
    const y = Math.floor(img.height / 2 - _ndc.y)
    if (x < 0 || y < 0 || x >= img.width || y >= img.height) return null
    const values: number[] = []
    for (let c = 0; c < img.channels; c++) values.push(img.data[sampleIndex(img, x, y, c)]!)
    return { x, y, values }
  }

  private createTexture(img: RasterImage): Texture {
    const n = img.width * img.height
    let tex: DataTexture
    if (img.data instanceof Uint8Array) {
      // 8-bit: normalised UNSIGNED_BYTE textures are filterable and mipmappable.
      const data =
        img.channels === 1 ? img.data : expandRgbToRgba(img.data, n, new Uint8Array(n * 4), 255)
      tex = new DataTexture(
        data,
        img.width,
        img.height,
        img.channels === 1 ? RedFormat : RGBAFormat,
        UnsignedByteType,
      )
      tex.generateMipmaps = true
      tex.minFilter = LinearMipmapLinearFilter
      tex.unpackAlignment = 1 // R8 rows aren't 4-byte aligned for odd widths
    } else {
      // 16-bit / float: R32F / RGBA32F in raw units (no precision lost to normalising).
      const src = img.data
      const data =
        img.channels === 1
          ? Float32Array.from(src)
          : expandRgbToRgba(src, n, new Float32Array(n * 4), 1)
      tex = new DataTexture(
        data,
        img.width,
        img.height,
        img.channels === 1 ? RedFormat : RGBAFormat,
        FloatType,
      )
      tex.generateMipmaps = false // float mipmap generation isn't universally supported
      const floatLinear = this.viewport.renderer.extensions.has('OES_texture_float_linear')
      tex.minFilter = floatLinear ? LinearFilter : NearestFilter
    }
    // Crisp pixels when zoomed in — this is a data viewer.
    tex.magFilter = NearestFilter
    tex.needsUpdate = true
    return tex
  }

  private listen<K extends keyof HTMLElementEventMap>(
    type: K,
    fn: (e: HTMLElementEventMap[K]) => void,
  ): void {
    const canvas = this.viewport.canvas
    canvas.addEventListener(type, fn)
    this.onDispose(() => canvas.removeEventListener(type, fn))
  }
}

const _ndc = new Vector3()

function expandRgbToRgba<T extends Uint8Array | Float32Array>(
  rgb: ArrayLike<number>,
  pixels: number,
  out: T,
  alpha: number,
): T {
  for (let p = 0; p < pixels; p++) {
    out[p * 4] = rgb[p * 3]!
    out[p * 4 + 1] = rgb[p * 3 + 1]!
    out[p * 4 + 2] = rgb[p * 3 + 2]!
    out[p * 4 + 3] = alpha
  }
  return out
}
