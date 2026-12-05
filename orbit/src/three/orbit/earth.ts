import {
  Color,
  Group,
  Mesh,
  ShaderMaterial,
  SphereGeometry,
  Vector3,
  type IUniform,
  type Quaternion,
  type Texture,
} from 'three'
import { DAY_NIGHT_GLSL } from './materials'
import { COLOR, type Ktx2TextureLoader } from '../core/ktx2'
import { LAYER } from '../core/hdr-pipeline'
import { disposeObject } from '../core/util'
import { EARTH_RADIUS_KM } from './frames'

export interface EarthOptions {
  /** Loads the KTX2 maps (shared per renderer). */
  loader: Ktx2TextureLoader
  /** URL of the equirectangular day texture (.ktx2). */
  dayTextureUrl: string
  /** URL of the equirectangular night-lights texture (.ktx2). */
  nightTextureUrl: string
  anisotropy?: number
  radius?: number
  widthSegments?: number
  heightSegments?: number
}

interface EarthUniforms {
  [name: string]: IUniform
  uDay: IUniform<Texture | null>
  uNight: IUniform<Texture | null>
  /** Flat colour shown until the day texture arrives. */
  uPlaceholder: IUniform<Color>
  /** Unit vector to the Sun, world (EME2000). */
  uSunDir: IUniform<Vector3>
}

const VERTEX = /* glsl */ `
  varying vec2 vUv;
  varying vec3 vNormalWorld;
  void main() {
    vUv = uv;
    vNormalWorld = normalize(mat3(modelMatrix) * normal);
    gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
  }
`

/*
 * Day side: day texture with soft diffuse shading (so the globe reads as a sphere);
 * night side: city lights. Blended through civil twilight (see DAY_NIGHT_GLSL).
 */
const FRAGMENT = /* glsl */ `
  uniform sampler2D uDay;
  uniform sampler2D uNight;
  uniform bool uHasDay;
  uniform bool uHasNight;
  uniform vec3 uPlaceholder;
  uniform vec3 uSunDir;
  varying vec2 vUv;
  varying vec3 vNormalWorld;
  ${DAY_NIGHT_GLSL}

  void main() {
    // KTX2 maps are stored top row first: flip v (see core/ktx2.ts).
    vec2 uv = vec2(vUv.x, 1.0 - vUv.y);
    float sinElev = dot(normalize(vNormalWorld), uSunDir);
    vec3 day = uHasDay ? texture2D(uDay, uv).rgb : uPlaceholder;
    vec3 lights = uHasNight ? texture2D(uNight, uv).rgb : vec3(0.0);
    vec3 lit = day * (0.3 + 0.7 * max(sinElev, 0.0));
    gl_FragColor = vec4(mix(nightSide(day, lights), lit, daylight(sinElev)), 1.0);
    #include <colorspace_fragment>
  }
`

/**
 * Textured Earth globe in a Z-up, body-fixed (ECEF-like) frame:
 *   +X → 0° lon on the equator, +Y → 90°E, +Z → north pole.
 *
 * `object` is the Earth's body-fixed frame, oriented in the EME2000 world frame by
 * `setOrientation` (ANISE ITRF93 → EME2000 rotation). Anything parented to `object`
 * (ground stations, etc.) follows Earth's rotation. Day / night comes from
 * `setSunDirection`, not scene lights, so the terminator matches the ground track.
 */
export class Earth {
  readonly object = new Group()
  /** Resolves once both textures are applied (or rejects if one failed to load). */
  readonly ready: Promise<void>

  private readonly uniforms: EarthUniforms & {
    uHasDay: IUniform<boolean>
    uHasNight: IUniform<boolean>
  }
  private readonly material: ShaderMaterial
  private disposed = false

  constructor(options: EarthOptions) {
    const radius = options.radius ?? EARTH_RADIUS_KM
    const geometry = new SphereGeometry(
      radius,
      options.widthSegments ?? 128,
      options.heightSegments ?? 64,
    )
    this.uniforms = {
      uDay: { value: null },
      uNight: { value: null },
      uHasDay: { value: false },
      uHasNight: { value: false },
      uPlaceholder: { value: new Color(0x1d3557) },
      uSunDir: { value: new Vector3(1, 0, 0) },
    }
    this.material = new ShaderMaterial({
      vertexShader: VERTEX,
      fragmentShader: FRAGMENT,
      uniforms: this.uniforms,
    })
    const mesh = new Mesh(geometry, this.material)
    mesh.name = 'earth-surface'
    mesh.layers.enable(LAYER.OCCLUDER) // hides orbit lines behind it (HdrPipeline)
    // SphereGeometry is Y-up with u=0.5 (0° lon) on +X. Rotating +90° about X takes
    // its poles onto Z and 90°E onto +Y, giving the frame described above.
    mesh.rotation.x = Math.PI / 2

    this.object.name = 'earth'
    this.object.add(mesh)

    const anisotropy = options.anisotropy
    this.ready = Promise.all([
      this.loadMap(options.loader, options.dayTextureUrl, anisotropy, 'uDay', 'uHasDay'),
      this.loadMap(options.loader, options.nightTextureUrl, anisotropy, 'uNight', 'uHasNight'),
    ]).then(() => undefined)
  }

  /** Set the body-fixed → EME2000 rotation. */
  setOrientation(q: Quaternion): void {
    this.object.quaternion.copy(q)
  }

  /** Set the direction to the Sun (world / EME2000; any length). */
  setSunDirection(dir: Vector3): void {
    this.uniforms.uSunDir.value.copy(dir).normalize()
  }

  dispose(): void {
    this.disposed = true
    this.uniforms.uDay.value?.dispose()
    this.uniforms.uNight.value?.dispose()
    this.object.removeFromParent()
    disposeObject(this.object)
  }

  private async loadMap(
    loader: Ktx2TextureLoader,
    url: string,
    anisotropy: number | undefined,
    map: 'uDay' | 'uNight',
    flag: 'uHasDay' | 'uHasNight',
  ): Promise<void> {
    const texture = await loader.load(url, { colorSpace: COLOR, anisotropy })
    if (this.disposed) {
      texture.dispose()
      return
    }
    this.uniforms[map].value = texture
    this.uniforms[flag].value = true
  }
}
