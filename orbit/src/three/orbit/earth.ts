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
import { COLOR, DATA, type Ktx2TextureLoader } from '../core/ktx2'
import { ATMOSPHERE_GLSL, SURFACE_ATMOSPHERE_DEFINES } from './atmosphere'
import { LAYER } from '../core/hdr-pipeline'
import { disposeObject } from '../core/util'
import { EARTH_RADIUS_KM } from './frames'

export interface EarthOptions {
  /** Loads the KTX2 maps (shared per renderer). */
  loader: Ktx2TextureLoader
  /** Equirectangular maps (.ktx2): day colour, night lights, water mask, terrain normals. */
  dayTextureUrl: string
  nightTextureUrl: string
  waterTextureUrl: string
  normalTextureUrl: string
  /** Atmosphere transmittance LUT (createTransmittanceLut). */
  transmittance: Texture
  anisotropy?: number
  radius?: number
  widthSegments?: number
  heightSegments?: number
}

/** Surface look, tunable at runtime. */
export interface EarthLook {
  /** Terrain relief: multiplies the normal map's slopes (1 = as baked). */
  relief: number
  /**
   * Ocean microfacet roughness (GGX). ~0.5 matches Cox-Munk wave slopes in a
   * ~7 m/s wind; lower = tighter, brighter glint (calmer sea).
   */
  oceanRoughness: number
  /** Atmosphere scattering on the surface (haze, reddened sunlight). */
  atmosphere: boolean
}

export const DEFAULT_EARTH_LOOK: EarthLook = { relief: 3, oceanRoughness: 0.42, atmosphere: true }

type MapName = 'uDay' | 'uNight' | 'uWater' | 'uNormal'
type MapFlag = 'uHasDay' | 'uHasNight' | 'uHasWater' | 'uHasNormal'

interface EarthUniforms {
  [name: string]: IUniform
  uDay: IUniform<Texture | null>
  uNight: IUniform<Texture | null>
  uWater: IUniform<Texture | null>
  uNormal: IUniform<Texture | null>
  uHasDay: IUniform<boolean>
  uHasNight: IUniform<boolean>
  uHasWater: IUniform<boolean>
  uHasNormal: IUniform<boolean>
  /** Flat colour shown until the day texture arrives. */
  uPlaceholder: IUniform<Color>
  /** Unit vector to the Sun, world (EME2000). Shared with the atmosphere shell. */
  uSunDir: IUniform<Vector3>
  uRelief: IUniform<number>
  uOceanRoughness: IUniform<number>
  uAtmosphere: IUniform<boolean>
  uTransmittance: IUniform<Texture>
}

const VERTEX = /* glsl */ `
  varying vec2 vUv;
  varying vec3 vNormalWorld;
  varying vec3 vWorldPos;
  varying vec3 vPole;
  void main() {
    vUv = uv;
    vNormalWorld = normalize(mat3(modelMatrix) * normal);
    // Body +Z (north pole) is the sphere geometry's +Y (see the mesh rotation).
    vPole = normalize(mat3(modelMatrix) * vec3(0.0, 1.0, 0.0));
    vec4 wp = modelMatrix * vec4(position, 1.0);
    vWorldPos = wp.xyz;
    gl_Position = projectionMatrix * viewMatrix * wp;
  }
`

/*
 * Radiance in the HDR scene's units (sunlit white Lambert surface = 1):
 *   land:   day albedo x cos(sun on the terrain normal) x sunlight transmittance
 *   ocean:  + GGX sun glint (Fresnel, water F0 0.02), flat surface
 *   night:  city lights, fading in through civil twilight (DAY_NIGHT_GLSL)
 *   then the view ray's atmosphere: surface x transmittance + inscattered light
 */
const FRAGMENT = /* glsl */ `
  uniform sampler2D uDay;
  uniform sampler2D uNight;
  uniform sampler2D uWater;
  uniform sampler2D uNormal;
  uniform bool uHasDay;
  uniform bool uHasNight;
  uniform bool uHasWater;
  uniform bool uHasNormal;
  uniform vec3 uPlaceholder;
  uniform vec3 uSunDir;
  uniform float uRelief;
  uniform float uOceanRoughness;
  uniform bool uAtmosphere;
  uniform sampler2D uTransmittance;
  varying vec2 vUv;
  varying vec3 vNormalWorld;
  varying vec3 vWorldPos;
  varying vec3 vPole;
  ${DAY_NIGHT_GLSL}
  ${ATMOSPHERE_GLSL}

  // GGX specular x cos: height-correlated Smith visibility, Schlick Fresnel.
  // Guarded for v ~ -l (Sun behind the limb: half vector undefined).
  float ggxSpecular(vec3 n, vec3 v, vec3 l, float roughness, float f0) {
    vec3 hv = v + l;
    if (dot(hv, hv) < 1e-6) return 0.0;
    vec3 h = normalize(hv);
    // Clamp to [0, 1]: rounding can push a dot product of unit vectors past 1, and
    // pow(1 - vh, 5) of the resulting negative base is NaN on GPUs (v ~ l: the Sun
    // behind the camera).
    float nl = clamp(dot(n, l), 0.0, 1.0);
    float nv = clamp(dot(n, v), 1e-4, 1.0);
    float nh = clamp(dot(n, h), 0.0, 1.0);
    float vh = clamp(dot(v, h), 0.0, 1.0);
    float a = roughness * roughness;
    float a2 = a * a;
    float d = nh * nh * (a2 - 1.0) + 1.0;
    float D = a2 / (ATM_PI * d * d);
    float F = f0 + (1.0 - f0) * pow(1.0 - vh, 5.0);
    float gv = nl * sqrt(nv * nv * (1.0 - a2) + a2);
    float gl = nv * sqrt(nl * nl * (1.0 - a2) + a2);
    return D * F * 0.5 / max(gv + gl, 1e-5) * nl;
  }

  void main() {
    // KTX2 maps are stored top row first: flip v (see core/ktx2.ts).
    vec2 uv = vec2(vUv.x, 1.0 - vUv.y);
    vec3 n = normalize(vNormalWorld);
    vec3 L = uSunDir;
    vec3 V = normalize(cameraPosition - vWorldPos);
    vec3 day = uHasDay ? texture2D(uDay, uv).rgb : uPlaceholder;
    vec3 lights = uHasNight ? texture2D(uNight, uv).rgb : vec3(0.0);
    float water = uHasWater ? texture2D(uWater, uv).r : 0.0;

    // Terrain normal (map: R east, G north, B up), land only.
    vec3 nT = n;
    vec3 east = cross(vPole, n);
    float le = length(east);
    if (uHasNormal && le > 1e-4) {
      east /= le;
      vec3 north = cross(n, east);
      vec3 t = texture2D(uNormal, uv).rgb * 2.0 - 1.0;
      nT = normalize((t.x * east + t.y * north) * (uRelief * (1.0 - water)) + t.z * n);
    }

    // Sunlight reaching the ground (reddens and fades towards the terminator).
    vec3 ground = vWorldPos * (R_PLANET / length(vWorldPos));
    vec3 sunT = uAtmosphere ? sunTransmittance(ground, L) : vec3(step(0.0, dot(n, L)));

    vec3 color = day * max(dot(nT, L), 0.0) * sunT;
    color += water * ggxSpecular(n, V, L, uOceanRoughness, 0.02) * SUN_IRRADIANCE * sunT;
    // Night: city lights (plus a trace of the day map so coastlines stay readable).
    color += (1.0 - daylight(dot(n, L))) * (lights + day * 0.03);

    if (uAtmosphere) {
      vec3 ro = cameraPosition;
      vec3 rd = -V;
      // End on the true sphere, not the polygon (whose facets dip ~0.5 km inside
      // it; the dense lowest layer would show them).
      vec2 tp = raySphere(ro, rd, R_PLANET);
      float tSurface = tp.y > tp.x ? max(tp.x, 0.0) : length(vWorldPos - ro);
      float t0 = max(raySphere(ro, rd, R_ATMO).x, 0.0);
      vec3 entry = ro + rd * t0;
      if (dot(entry, L) < SHADOW_MU * length(entry) && dot(n, L) < SHADOW_MU) {
        // Whole path in the night: no sunlight to scatter, just dim the lights.
        color *= atmTransmittance(ro, rd, t0, tSurface);
      } else {
        vec3 inscatter, transmittance;
        atmIntegrate(ro, rd, t0, tSurface, L, inscatter, transmittance);
        color = color * transmittance + inscatter;
      }
    }
    // Keep the HDR buffer finite: one NaN / Inf pixel smears into a flickering
    // block through the bloom blur. Test for NaN first: min(NaN, x) may return x
    // (IEEE minNum), which turned a NaN into a bright, blooming spot.
    if (any(isnan(color)) || any(isinf(color))) color = vec3(0.0);
    color = clamp(color, 0.0, 1e4);
    gl_FragColor = vec4(color, 1.0);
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

  private readonly uniforms: EarthUniforms
  private readonly material: ShaderMaterial
  private disposed = false

  constructor(options: EarthOptions) {
    const radius = options.radius ?? EARTH_RADIUS_KM
    const geometry = new SphereGeometry(
      radius,
      options.widthSegments ?? 256,
      options.heightSegments ?? 128,
    )
    this.uniforms = {
      uDay: { value: null },
      uNight: { value: null },
      uWater: { value: null },
      uNormal: { value: null },
      uHasDay: { value: false },
      uHasNight: { value: false },
      uHasWater: { value: false },
      uHasNormal: { value: false },
      uPlaceholder: { value: new Color(0x1d3557) },
      uSunDir: { value: new Vector3(1, 0, 0) },
      uRelief: { value: DEFAULT_EARTH_LOOK.relief },
      uOceanRoughness: { value: DEFAULT_EARTH_LOOK.oceanRoughness },
      uAtmosphere: { value: DEFAULT_EARTH_LOOK.atmosphere },
      uTransmittance: { value: options.transmittance },
    }
    this.material = new ShaderMaterial({
      defines: { ...SURFACE_ATMOSPHERE_DEFINES },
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

    const { loader, anisotropy } = options
    this.ready = Promise.all([
      this.loadMap(loader, options.dayTextureUrl, COLOR, anisotropy, 'uDay', 'uHasDay'),
      this.loadMap(loader, options.nightTextureUrl, COLOR, anisotropy, 'uNight', 'uHasNight'),
      this.loadMap(loader, options.waterTextureUrl, DATA, anisotropy, 'uWater', 'uHasWater'),
      this.loadMap(loader, options.normalTextureUrl, DATA, anisotropy, 'uNormal', 'uHasNormal'),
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

  /** Unit vector to the Sun, updated in place (share it with the atmosphere shell). */
  get sunDirection(): Vector3 {
    return this.uniforms.uSunDir.value
  }

  setLook(look: Partial<EarthLook>): void {
    if (look.relief !== undefined) this.uniforms.uRelief.value = look.relief
    if (look.oceanRoughness !== undefined) this.uniforms.uOceanRoughness.value = look.oceanRoughness
    if (look.atmosphere !== undefined) this.uniforms.uAtmosphere.value = look.atmosphere
  }

  dispose(): void {
    this.disposed = true
    this.uniforms.uDay.value?.dispose()
    this.uniforms.uNight.value?.dispose()
    this.uniforms.uWater.value?.dispose()
    this.uniforms.uNormal.value?.dispose()
    this.object.removeFromParent()
    disposeObject(this.object)
  }

  private async loadMap(
    loader: Ktx2TextureLoader,
    url: string,
    colorSpace: typeof COLOR | typeof DATA,
    anisotropy: number | undefined,
    map: MapName,
    flag: MapFlag,
  ): Promise<void> {
    const texture = await loader.load(url, { colorSpace, anisotropy })
    if (this.disposed) {
      texture.dispose()
      return
    }
    this.uniforms[map].value = texture
    this.uniforms[flag].value = true
  }
}
