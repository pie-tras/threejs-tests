import { Color, MeshLambertMaterial, SRGBColorSpace, TextureLoader, type Texture } from 'three'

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
 * Sun-lit day-side Earth material (simple Lambert shading; the day/night shader
 * replaces this in the visual pass). Shows a flat placeholder colour until a map
 * is assigned, so the globe is visible while the texture streams in.
 */
export function createEarthDayMaterial(): MeshLambertMaterial {
  return new MeshLambertMaterial({ color: new Color(0x1d3557) })
}

/** Assign a colour map to a material and reset the placeholder tint. */
export function applyColorMap(material: MeshLambertMaterial, map: Texture): void {
  material.map = map
  material.color.set(0xffffff)
  material.needsUpdate = true
}
