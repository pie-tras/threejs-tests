import { SRGBColorSpace, TextureLoader, type Texture } from 'three'

const loader = new TextureLoader()

export interface ColorTextureOptions {
  /** Max anisotropic filtering; pass `renderer.capabilities.getMaxAnisotropy()`. */
  anisotropy?: number | undefined
}

/** Load an sRGB colour texture (albedo / day / night maps). */
export async function loadColorTexture(
  url: string,
  { anisotropy = 1 }: ColorTextureOptions = {},
): Promise<Texture> {
  const texture = await loader.loadAsync(url)
  texture.colorSpace = SRGBColorSpace
  texture.anisotropy = anisotropy
  return texture
}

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
