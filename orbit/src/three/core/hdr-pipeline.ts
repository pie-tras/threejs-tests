import {
  HalfFloatType,
  Layers,
  MeshBasicMaterial,
  ShaderChunk,
  ShaderMaterial,
  Vector2,
  WebGLRenderTarget,
  type Camera,
  type Scene,
  type Texture,
  type WebGLRenderer,
} from 'three'
import { FullScreenQuad } from 'three/addons/postprocessing/Pass.js'
import { UnrealBloomPass } from 'three/addons/postprocessing/UnrealBloomPass.js'

/**
 * Object layers the pipeline renders in separate passes (see HdrPipeline).
 *  - SCENE (0, three's default): lit content, rendered in HDR and tone mapped.
 *  - OVERLAY: lines, markers and other UI-like graphics, drawn after tone mapping
 *    in their exact display colours, unaffected by exposure and bloom.
 *  - OCCLUDER: solid bodies (Earth, Moon) that hide overlays behind them. Put them
 *    on SCENE too; this layer only feeds the overlay pass's depth pre-pass.
 */
export const LAYER = { SCENE: 0, OVERLAY: 1, OCCLUDER: 2 } as const

export type ToneMap = 'agx' | 'aces' | 'neutral'

export interface HdrSettings {
  /** Exposure in stops (EV): scene radiance × 2^ev before tone mapping. */
  exposureEv: number
  /** Bloom amount (UnrealBloomPass strength); 0 turns the pass off. */
  bloomStrength: number
  toneMap: ToneMap
}

export const DEFAULT_HDR_SETTINGS: HdrSettings = {
  exposureEv: 0,
  bloomStrength: 0.35,
  toneMap: 'neutral',
}

/**
 * Bloom picks up what is brighter than this on the display (after exposure), so it
 * tracks exposure changes: only the Sun, specular glints, etc. bloom.
 */
const BLOOM_DISPLAY_THRESHOLD = 1.6
const BLOOM_RADIUS = 0.5

const TONE_MAP_FN: Record<ToneMap, string> = {
  agx: 'AgXToneMapping',
  aces: 'ACESFilmicToneMapping',
  neutral: 'NeutralToneMapping',
}

/** three's tone curves, with exposure applied by us (not the renderer's uniform). */
const TONE_MAP_GLSL = ShaderChunk.tonemapping_pars_fragment.replace(
  'uniform float toneMappingExposure;',
  'const float toneMappingExposure = 1.0;',
)

const QUAD_VERTEX = /* glsl */ `
  varying vec2 vUv;
  void main() {
    vUv = uv;
    gl_Position = vec4(position.xy, 0.0, 1.0);
  }
`

/** HDR scene -> exposure -> tone curve, written linear (0..1) to the LDR target. */
function toneMapMaterial(toneMap: ToneMap): ShaderMaterial {
  return new ShaderMaterial({
    name: 'HdrToneMap',
    uniforms: { tHdr: { value: null }, uExposure: { value: 1 } },
    vertexShader: QUAD_VERTEX,
    fragmentShader: /* glsl */ `
      ${TONE_MAP_GLSL}
      uniform sampler2D tHdr;
      uniform float uExposure;
      varying vec2 vUv;
      void main() {
        vec3 hdr = texture2D(tHdr, vUv).rgb * uExposure;
        gl_FragColor = vec4(${TONE_MAP_FN[toneMap]}(hdr), 1.0);
      }
    `,
    depthTest: false,
    depthWrite: false,
  })
}

/** LDR target -> screen, with the renderer's output encoding (sRGB). */
function outputMaterial(): ShaderMaterial {
  return new ShaderMaterial({
    name: 'HdrOutput',
    uniforms: { tLdr: { value: null } },
    vertexShader: QUAD_VERTEX,
    fragmentShader: /* glsl */ `
      uniform sampler2D tLdr;
      varying vec2 vUv;
      void main() {
        gl_FragColor = vec4(texture2D(tLdr, vUv).rgb, 1.0);
        #include <colorspace_fragment>
      }
    `,
    depthTest: false,
    depthWrite: false,
  })
}

/**
 * Multi-pass renderer for a scene with real brightness ratios:
 *
 *   1. SCENE layer -> half-float target (MSAA), linear radiance, unbounded
 *   2. bloom: what is brighter than the display threshold glows (UnrealBloomPass)
 *   3. exposure × tone curve (Khronos PBR Neutral by default) -> LDR target (half float, linear)
 *   4. OCCLUDER layer, depth only -> LDR target's depth (so overlays hide behind Earth)
 *   5. OVERLAY layer -> LDR target, untouched by exposure / tone curve / bloom
 *   6. LDR -> screen with sRGB encoding
 *
 * Hook it into a Viewport with `viewport.setRenderFunction(pipeline.render)` and
 * call `setSize` on resize (drawing-buffer pixels).
 */
export class HdrPipeline {
  readonly settings: HdrSettings
  /** Extra exposure (stops) on top of `settings.exposureEv`, e.g. from auto-exposure. */
  adaptationEv = 0

  private readonly hdr: WebGLRenderTarget
  private readonly ldr: WebGLRenderTarget
  private readonly bloomPass: UnrealBloomPass
  private toneMapMat: ShaderMaterial
  private readonly outputMat = outputMaterial()
  private readonly toneQuad: FullScreenQuad
  private readonly outputQuad: FullScreenQuad
  private readonly depthOnly = new MeshBasicMaterial({ colorWrite: false })
  private readonly savedLayers = new Layers()

  constructor(settings: Partial<HdrSettings> = {}, samples = 4) {
    this.settings = { ...DEFAULT_HDR_SETTINGS, ...settings }
    const targetOptions = { type: HalfFloatType, samples, depthBuffer: true }
    this.hdr = new WebGLRenderTarget(1, 1, targetOptions)
    this.ldr = new WebGLRenderTarget(1, 1, targetOptions)
    this.bloomPass = new UnrealBloomPass(
      new Vector2(1, 1),
      this.settings.bloomStrength,
      BLOOM_RADIUS,
      1,
    )
    this.toneMapMat = toneMapMaterial(this.settings.toneMap)
    this.toneQuad = new FullScreenQuad(this.toneMapMat)
    this.outputQuad = new FullScreenQuad(this.outputMat)
    this.outputMat.uniforms['tLdr']!.value = this.ldr.texture
  }

  /** Linear exposure multiplier: 2^(settings.exposureEv + adaptationEv). */
  get exposure(): number {
    return 2 ** (this.settings.exposureEv + this.adaptationEv)
  }

  /** The scene-referred HDR image after the last render (e.g. for metering). */
  get hdrTexture(): Texture {
    return this.hdr.texture
  }

  setSettings(settings: Partial<HdrSettings>): void {
    const toneMapChanged =
      settings.toneMap !== undefined && settings.toneMap !== this.settings.toneMap
    Object.assign(this.settings, settings)
    if (toneMapChanged) {
      this.toneMapMat.dispose()
      this.toneMapMat = toneMapMaterial(this.settings.toneMap)
      this.toneQuad.material = this.toneMapMat
    }
  }

  setSize(pixelWidth: number, pixelHeight: number): void {
    this.hdr.setSize(pixelWidth, pixelHeight)
    this.ldr.setSize(pixelWidth, pixelHeight)
    this.bloomPass.setSize(pixelWidth, pixelHeight)
  }

  readonly render = (renderer: WebGLRenderer, scene: Scene, camera: Camera): void => {
    const autoClear = renderer.autoClear
    renderer.autoClear = false
    this.savedLayers.mask = camera.layers.mask
    const exposure = this.exposure

    // 1. Scene radiance.
    camera.layers.set(LAYER.SCENE)
    renderer.setRenderTarget(this.hdr)
    renderer.setClearColor(0x000000, 1)
    renderer.clear(true, true, true)
    renderer.render(scene, camera)

    // 2. Bloom (added into the HDR target). Threshold in scene units, so the same
    // display brightness blooms at any exposure.
    if (this.settings.bloomStrength > 0) {
      this.bloomPass.strength = this.settings.bloomStrength
      this.bloomPass.threshold = BLOOM_DISPLAY_THRESHOLD / exposure
      this.bloomPass.render(renderer, null as unknown as WebGLRenderTarget, this.hdr, 0, false)
    }

    // 3. Exposure + tone curve.
    this.toneMapMat.uniforms['tHdr']!.value = this.hdr.texture
    this.toneMapMat.uniforms['uExposure']!.value = exposure
    renderer.setRenderTarget(this.ldr)
    renderer.clear(true, true, true)
    this.toneQuad.render(renderer)

    // 4 + 5. Overlays, depth-tested against the solid bodies. A Color background
    // makes three clear the target at the start of render(): drop it meanwhile.
    const background = scene.background
    scene.background = null
    camera.layers.set(LAYER.OCCLUDER)
    const override = scene.overrideMaterial
    scene.overrideMaterial = this.depthOnly
    renderer.render(scene, camera)
    scene.overrideMaterial = override
    camera.layers.set(LAYER.OVERLAY)
    renderer.render(scene, camera)
    scene.background = background

    // 6. To the screen.
    renderer.setRenderTarget(null)
    this.outputQuad.render(renderer)

    camera.layers.mask = this.savedLayers.mask
    renderer.autoClear = autoClear
  }

  dispose(): void {
    this.hdr.dispose()
    this.ldr.dispose()
    this.bloomPass.dispose()
    this.toneMapMat.dispose()
    this.outputMat.dispose()
    this.toneQuad.dispose()
    this.outputQuad.dispose()
    this.depthOnly.dispose()
  }
}
