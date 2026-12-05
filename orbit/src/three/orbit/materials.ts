/**
 * Day / night compositing shared by the globe and the ground-track map, so both
 * draw the same terminator.
 *
 *   daylight(sinElev): 1 with the Sun above the apparent horizon (+0.83°:
 *   refraction + solar radius), 0 below civil twilight (−6°), smooth between.
 *   sinElev = dot(surface normal, unit vector to the Sun).
 *
 *   nightSide(day, lights): city lights over a very dim day map (so coastlines
 *   stay faintly readable).
 *
 * Textures are sRGB (decoded on sampling, linear maths here).
 */
export const DAY_NIGHT_GLSL = /* glsl */ `
  float daylight(float sinElev) {
    return smoothstep(-0.1045, 0.0145, sinElev);
  }
  vec3 nightSide(vec3 day, vec3 lights) {
    return day * 0.06 + lights;
  }
`
