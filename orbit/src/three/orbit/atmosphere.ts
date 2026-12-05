import {
  AdditiveBlending,
  BackSide,
  Mesh,
  ShaderMaterial,
  SphereGeometry,
  type Vector3,
} from 'three'
import { LAYER } from '../core/hdr-pipeline'
import { EARTH_RADIUS_KM } from './frames'

/** Top of the modelled atmosphere above the surface, km (density is ~1e-6 there). */
export const ATMOSPHERE_HEIGHT_KM = 100

/**
 * Single-scattering atmosphere (Rayleigh + Mie + ozone absorption), ray-marched per
 * pixel. Units: km, and radiance in the HDR scene's scale where a sunlit white
 * Lambert surface is 1 (so the Sun's irradiance is π).
 *
 * Shared by the Earth shader (sunlight reaching the ground, haze over the
 * surface) and the AtmosphereShell (the sky / limb glow around the planet), so
 * both use one physical model. Coefficients are the usual Earth values
 * (Bruneton 2017 / Hillaire 2020).
 *
 * Needs: uniform vec3 uSunDir (unit, world); defines VIEW_STEPS, LIGHT_STEPS.
 * The planet is centred at the world origin.
 */
export const ATMOSPHERE_GLSL = /* glsl */ `
  const float ATM_PI = 3.14159265;
  const float R_PLANET = ${EARTH_RADIUS_KM.toFixed(3)};
  const float R_ATMO = ${(EARTH_RADIUS_KM + ATMOSPHERE_HEIGHT_KM).toFixed(3)};
  const vec3 BETA_R = vec3(5.802e-3, 13.558e-3, 33.1e-3); // Rayleigh scattering, 1/km
  const float H_R = 8.0;                                   // scale height, km
  const float BETA_M_S = 3.996e-3;                         // Mie scattering, 1/km
  const float BETA_M_E = 4.440e-3;                         // Mie extinction, 1/km
  const float H_M = 1.2;
  const float MIE_G = 0.8;
  const vec3 BETA_O = vec3(0.650e-3, 1.881e-3, 0.085e-3);  // ozone absorption, 1/km
  const float SUN_IRRADIANCE = ATM_PI;                     // white Lambert surface -> 1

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

  // Optical depth (Rayleigh, Mie, ozone) from p towards the Sun; huge in the
  // planet's shadow.
  vec3 depthToSun(vec3 p, vec3 L) {
    float b = dot(p, L);
    vec3 hp = p - b * L;
    if (b < 0.0 && dot(hp, hp) < R_PLANET * R_PLANET) return vec3(1e9);
    float tTop = raySphere(p, L, R_ATMO).y;
    float dt = max(tTop, 0.0) / float(LIGHT_STEPS);
    vec3 sum = vec3(0.0);
    for (int i = 0; i < LIGHT_STEPS; i++) {
      vec3 q = p + L * ((float(i) + 0.5) * dt);
      sum += atmDensity(max(length(q) - R_PLANET, 0.0));
    }
    return sum * dt;
  }

  // Sunlight transmittance at p (colour of the light reaching that point).
  vec3 sunTransmittance(vec3 p, vec3 L) {
    return exp(-atmExtinction(depthToSun(p, L)));
  }

  float phaseRayleigh(float mu) { return 3.0 / (16.0 * ATM_PI) * (1.0 + mu * mu); }

  // Cornette-Shanks (a Henyey-Greenstein refinement, better for Mie).
  float phaseMie(float mu) {
    float g2 = MIE_G * MIE_G;
    return 3.0 / (8.0 * ATM_PI) * ((1.0 - g2) * (1.0 + mu * mu))
      / ((2.0 + g2) * pow(1.0 + g2 - 2.0 * MIE_G * mu, 1.5));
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
      vec3 T = exp(-atmExtinction(depth + depthToSun(p, L)));
      sumR += T * d.x;
      sumM += T * d.y;
      depth += 0.5 * d;
    }
    float mu = dot(rd, L);
    inscatter = SUN_IRRADIANCE * (sumR * BETA_R * phaseRayleigh(mu) + sumM * BETA_M_S * phaseMie(mu));
    transmittance = exp(-atmExtinction(depth));
  }
`

export const ATMOSPHERE_DEFINES = { VIEW_STEPS: 16, LIGHT_STEPS: 6 }

/**
 * The sky around the planet: a sphere just outside the atmosphere, drawn from the
 * inside faces (so it works with the camera inside or outside the atmosphere),
 * adding the light scattered along each view ray that misses the Earth. Rays that
 * hit the Earth are covered by the Earth's own depth (and get their haze in the
 * Earth shader). Additive over stars / space.
 */
export class AtmosphereShell {
  readonly mesh: Mesh<SphereGeometry, ShaderMaterial>

  constructor(sunDir: Vector3) {
    // Polygon chords dip inside the true sphere; pad so the mesh covers it.
    const radius = (EARTH_RADIUS_KM + ATMOSPHERE_HEIGHT_KM) * 1.01
    this.mesh = new Mesh(
      new SphereGeometry(radius, 128, 64),
      new ShaderMaterial({
        name: 'AtmosphereShell',
        defines: { ...ATMOSPHERE_DEFINES },
        uniforms: { uSunDir: { value: sunDir } },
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
            gl_FragColor = vec4(inscatter, 1.0);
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
