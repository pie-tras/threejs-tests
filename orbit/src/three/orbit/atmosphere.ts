import {
  AdditiveBlending,
  BackSide,
  ClampToEdgeWrapping,
  HalfFloatType,
  LinearFilter,
  Mesh,
  ShaderMaterial,
  SphereGeometry,
  WebGLRenderTarget,
  type Texture,
  type Vector3,
  type WebGLRenderer,
} from 'three'
import { FullScreenQuad } from 'three/addons/postprocessing/Pass.js'
import { LAYER } from '../core/hdr-pipeline'
import { EARTH_RADIUS_KM } from './frames'

/** Top of the modelled atmosphere above the surface, km (density is ~1e-6 there). */
export const ATMOSPHERE_HEIGHT_KM = 100

/**
 * Single-scattering atmosphere (Rayleigh + Mie + ozone absorption), ray-marched per
 * pixel. Units: km, and radiance in the HDR scene's scale where a sunlit white
 * Lambert surface is 1 (so the Sun's irradiance is π). Coefficients are the usual
 * Earth values (Bruneton 2017 / Hillaire 2020). The planet is centred at the world
 * origin.
 *
 * Sunlight transmittance (how much of the Sun's light reaches a point, and how
 * reddened) is precomputed once into a small lookup texture (createTransmittanceLut,
 * Bruneton's (r, mu) parameterisation), so each view-ray sample costs one texture
 * read instead of a second ray march towards the Sun.
 */
const LUT_WIDTH = 256 // mu (view zenith)
const LUT_HEIGHT = 64 // r (altitude)

/** Constants, density profiles, phase functions and the LUT mapping. */
const ATMOSPHERE_COMMON_GLSL = /* glsl */ `
  const float ATM_PI = 3.14159265;
  const float R_PLANET = ${EARTH_RADIUS_KM.toFixed(3)};
  const float R_ATMO = ${(EARTH_RADIUS_KM + ATMOSPHERE_HEIGHT_KM).toFixed(3)};
  const float ATM_H = ${Math.sqrt((EARTH_RADIUS_KM + ATMOSPHERE_HEIGHT_KM) ** 2 - EARTH_RADIUS_KM ** 2).toFixed(4)}; // sqrt(R_ATMO^2 - R_PLANET^2): horizon ray length at the ground
  const vec3 BETA_R = vec3(5.802e-3, 13.558e-3, 33.1e-3); // Rayleigh scattering, 1/km
  const float H_R = 8.0;                                   // scale height, km
  const float BETA_M_S = 3.996e-3;                         // Mie scattering, 1/km
  const float BETA_M_E = 4.440e-3;                         // Mie extinction, 1/km
  const float H_M = 1.2;
  const float MIE_G = 0.8;
  const vec3 BETA_O = vec3(0.650e-3, 1.881e-3, 0.085e-3);  // ozone absorption, 1/km
  const float SUN_IRRADIANCE = ATM_PI;                     // white Lambert surface -> 1
  const float SUN_ANGULAR_RADIUS = 0.00465;                // rad: width of the shadow edge
  const float LUT_W = ${LUT_WIDTH.toFixed(1)};
  const float LUT_H = ${LUT_HEIGHT.toFixed(1)};

  // Ray / origin-centred sphere: (t near, t far); far < near on a miss. Uses the
  // closest-approach form, which stays accurate for distant ray origins.
  vec2 raySphere(vec3 ro, vec3 rd, float r) {
    float b = dot(ro, rd);
    vec3 h = ro - b * rd;
    float d2 = r * r - dot(h, h);
    if (d2 < 0.0) return vec2(1e9, -1e9);
    float s = sqrt(d2);
    return vec2(-b - s, -b + s);
  }

  // Density profiles at altitude h (km): Rayleigh, Mie, ozone (tent at 25 +- 15 km).
  vec3 atmDensity(float h) {
    return vec3(exp(-h / H_R), exp(-h / H_M), max(0.0, 1.0 - abs(h - 25.0) / 15.0));
  }

  vec3 atmExtinction(vec3 depth) {
    return BETA_R * depth.x + BETA_M_E * depth.y + BETA_O * depth.z;
  }

  float phaseRayleigh(float mu) { return 3.0 / (16.0 * ATM_PI) * (1.0 + mu * mu); }

  // Cornette-Shanks (a Henyey-Greenstein refinement, better for Mie).
  float phaseMie(float mu) {
    float g2 = MIE_G * MIE_G;
    return 3.0 / (8.0 * ATM_PI) * ((1.0 - g2) * (1.0 + mu * mu))
      / ((2.0 + g2) * pow(1.0 + g2 - 2.0 * MIE_G * mu, 1.5));
  }

  // Transmittance LUT coordinates for radius r, cos(zenith) mu (Bruneton 2017):
  // x = distance to the top of the atmosphere between its min and max for this r.
  vec2 transmittanceUv(float r, float mu) {
    float rho = sqrt(max(r * r - R_PLANET * R_PLANET, 0.0));
    float d = max(-r * mu + sqrt(max(r * r * (mu * mu - 1.0) + R_ATMO * R_ATMO, 0.0)), 0.0);
    float dMin = R_ATMO - r;
    float dMax = rho + ATM_H;
    float xMu = (d - dMin) / max(dMax - dMin, 1e-6);
    float xR = rho / ATM_H;
    return vec2(0.5 / LUT_W + xMu * (1.0 - 1.0 / LUT_W), 0.5 / LUT_H + xR * (1.0 - 1.0 / LUT_H));
  }
`

/**
 * Functions for materials. Needs: uniform vec3 uSunDir (unit, world), uniform
 * sampler2D uTransmittance (createTransmittanceLut); define VIEW_STEPS.
 */
export const ATMOSPHERE_GLSL = /* glsl */ `
  ${ATMOSPHERE_COMMON_GLSL}

  // Sunlight transmittance at p: the colour of the light reaching it. Fades over
  // the Sun's angular size as the Sun sets behind the planet (penumbra).
  vec3 sunTransmittance(vec3 p, vec3 L) {
    float len = length(p);
    float r = clamp(len, R_PLANET, R_ATMO);
    float mu = dot(p, L) / len;
    float muHorizon = -sqrt(max(1.0 - (R_PLANET * R_PLANET) / (r * r), 0.0));
    float visible = smoothstep(muHorizon - SUN_ANGULAR_RADIUS, muHorizon + SUN_ANGULAR_RADIUS, mu);
    if (visible <= 0.0) return vec3(0.0);
    return visible * texture2D(uTransmittance, transmittanceUv(r, max(mu, muHorizon))).rgb;
  }

  // Single scattering along ro + t rd, t in [t0, t1]: light scattered towards the
  // viewer (inscatter) and the transmittance of the segment.
  void atmIntegrate(vec3 ro, vec3 rd, float t0, float t1, vec3 L, out vec3 inscatter, out vec3 transmittance) {
    float dt = max(t1 - t0, 0.0) / float(VIEW_STEPS);
    vec3 depth = vec3(0.0);
    vec3 sumR = vec3(0.0);
    vec3 sumM = vec3(0.0);
    for (int i = 0; i < VIEW_STEPS; i++) {
      vec3 p = ro + rd * (t0 + (float(i) + 0.5) * dt);
      vec3 d = atmDensity(max(length(p) - R_PLANET, 0.0)) * dt;
      depth += 0.5 * d;
      vec3 T = exp(-atmExtinction(depth)) * sunTransmittance(p, L);
      sumR += T * d.x;
      sumM += T * d.y;
      depth += 0.5 * d;
    }
    float mu = dot(rd, L);
    inscatter = SUN_IRRADIANCE * (sumR * BETA_R * phaseRayleigh(mu) + sumM * BETA_M_S * phaseMie(mu));
    transmittance = exp(-atmExtinction(depth));
  }

  // Transmittance only, coarse (4 samples): for paths entirely in the planet's shadow.
  vec3 atmTransmittance(vec3 ro, vec3 rd, float t0, float t1) {
    float dt = max(t1 - t0, 0.0) / 4.0;
    vec3 depth = vec3(0.0);
    for (int i = 0; i < 4; i++) {
      depth += atmDensity(max(length(ro + rd * (t0 + (float(i) + 0.5) * dt)) - R_PLANET, 0.0));
    }
    return exp(-atmExtinction(depth * dt));
  }

  // Both ends of a segment below this sun elevation (cos) => all of it is in the
  // planet's shadow: the horizon from the top of the atmosphere is at -0.176, and
  // p.L is linear along the chord, so its middle is at least as deep.
  const float SHADOW_MU = -0.19;
`

/** Limb / sky rays (long, grazing paths). */
export const ATMOSPHERE_DEFINES = { VIEW_STEPS: 16 }
/** Over the planet's surface (short, smooth paths): fewer samples suffice. */
export const SURFACE_ATMOSPHERE_DEFINES = { VIEW_STEPS: 12 }

/**
 * Precompute the transmittance LUT (LUT_WIDTH x LUT_HEIGHT, half float): for each
 * altitude and zenith angle, exp(-optical depth) to the top of the atmosphere,
 * integrated with 64 samples. Render it once per renderer (refill it with
 * renderTransmittanceLut after a context loss).
 */
export function createTransmittanceLut(renderer: WebGLRenderer): WebGLRenderTarget {
  const target = new WebGLRenderTarget(LUT_WIDTH, LUT_HEIGHT, {
    type: HalfFloatType,
    depthBuffer: false,
    generateMipmaps: false,
    minFilter: LinearFilter,
    magFilter: LinearFilter,
    wrapS: ClampToEdgeWrapping,
    wrapT: ClampToEdgeWrapping,
  })
  renderTransmittanceLut(renderer, target)
  return target
}

/** (Re)fill a LUT target, e.g. after a WebGL context restore. */
export function renderTransmittanceLut(renderer: WebGLRenderer, target: WebGLRenderTarget): void {
  const material = new ShaderMaterial({
    name: 'AtmosphereTransmittanceLut',
    vertexShader: /* glsl */ `
      void main() { gl_Position = vec4(position.xy, 0.0, 1.0); }
    `,
    fragmentShader: /* glsl */ `
      ${ATMOSPHERE_COMMON_GLSL}
      void main() {
        // Inverse of transmittanceUv at this texel's centre.
        float xMu = (gl_FragCoord.x - 0.5) / (LUT_W - 1.0);
        float xR = (gl_FragCoord.y - 0.5) / (LUT_H - 1.0);
        float rho = ATM_H * xR;
        float r = sqrt(rho * rho + R_PLANET * R_PLANET);
        float dMin = R_ATMO - r;
        float dMax = rho + ATM_H;
        float d = dMin + xMu * (dMax - dMin);
        float mu = d <= 0.0 ? 1.0 : clamp((ATM_H * ATM_H - rho * rho - d * d) / (2.0 * r * d), -1.0, 1.0);
        const int N = 64;
        float dt = d / float(N);
        vec3 depth = vec3(0.0);
        for (int i = 0; i < N; i++) {
          float t = (float(i) + 0.5) * dt;
          float ri = sqrt(max(r * r + t * t + 2.0 * r * mu * t, 0.0)); // rounds < 0 on horizon rays
          depth += atmDensity(max(ri - R_PLANET, 0.0));
        }
        gl_FragColor = vec4(exp(-atmExtinction(depth * dt)), 1.0);
      }
    `,
    depthTest: false,
    depthWrite: false,
  })
  const quad = new FullScreenQuad(material)
  const previous = renderer.getRenderTarget()
  renderer.setRenderTarget(target)
  quad.render(renderer)
  renderer.setRenderTarget(previous)
  quad.dispose()
  material.dispose()
}

/**
 * The sky around the planet: a sphere just outside the atmosphere, drawn from the
 * inside faces (so it works with the camera inside or outside the atmosphere),
 * adding the light scattered along each view ray that misses the Earth. Rays that
 * hit the Earth are covered by the Earth's own depth (and get their haze in the
 * Earth shader). Additive over stars / space.
 */
export class AtmosphereShell {
  readonly mesh: Mesh<SphereGeometry, ShaderMaterial>

  constructor(sunDir: Vector3, transmittance: Texture) {
    // Polygon chords dip inside the true sphere; pad so the mesh covers it.
    const radius = (EARTH_RADIUS_KM + ATMOSPHERE_HEIGHT_KM) * 1.01
    this.mesh = new Mesh(
      new SphereGeometry(radius, 128, 64),
      new ShaderMaterial({
        name: 'AtmosphereShell',
        defines: { ...ATMOSPHERE_DEFINES },
        uniforms: { uSunDir: { value: sunDir }, uTransmittance: { value: transmittance } },
        vertexShader: /* glsl */ `
          varying vec3 vWorldPos;
          void main() {
            vec4 wp = modelMatrix * vec4(position, 1.0);
            vWorldPos = wp.xyz;
            gl_Position = projectionMatrix * viewMatrix * wp;
          }
        `,
        fragmentShader: /* glsl */ `
          uniform vec3 uSunDir;
          uniform sampler2D uTransmittance;
          varying vec3 vWorldPos;
          ${ATMOSPHERE_GLSL}
          void main() {
            vec3 ro = cameraPosition;
            vec3 rd = normalize(vWorldPos - ro);
            vec2 ta = raySphere(ro, rd, R_ATMO);
            if (ta.y < 0.0 || ta.y < ta.x) discard;
            float t0 = max(ta.x, 0.0);
            float t1 = ta.y;
            vec2 tp = raySphere(ro, rd, R_PLANET);
            if (tp.y > tp.x && tp.x > 0.0) t1 = min(t1, tp.x);
            vec3 inscatter, transmittance;
            atmIntegrate(ro, rd, t0, t1, uSunDir, inscatter, transmittance);
            if (any(isnan(inscatter)) || any(isinf(inscatter))) inscatter = vec3(0.0);
            gl_FragColor = vec4(clamp(inscatter, 0.0, 1e4), 1.0);
          }
        `,
        side: BackSide,
        transparent: true,
        blending: AdditiveBlending,
        depthWrite: false,
      }),
    )
    this.mesh.name = 'atmosphere'
    this.mesh.layers.set(LAYER.SCENE)
    this.mesh.renderOrder = 10 // after the Earth (its depth hides rays that hit it)
  }

  setVisible(visible: boolean): void {
    this.mesh.visible = visible
  }

  dispose(): void {
    this.mesh.removeFromParent()
    this.mesh.geometry.dispose()
    this.mesh.material.dispose()
  }
}
