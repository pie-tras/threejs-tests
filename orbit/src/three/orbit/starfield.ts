import { BackSide, BoxGeometry, Mesh, ShaderMaterial, type Texture } from 'three'
import { LAYER } from '../core/hdr-pipeline'

/**
 * Background sky from an HDR cube map in the EME2000 frame (+X -> RA 0h,
 * +Z -> north celestial pole; OpenGL face convention, see tools/textures). The cube
 * is sampled with the world view direction directly, so the stars sit exactly
 * where they are in the sky and stay fixed as the camera moves and turns.
 *
 * Drawn first (renderOrder), with no depth test / write: every other object covers
 * it. Values are scene radiance; `intensity` scales them against the rest of the
 * HDR scene (the pipeline's exposure decides what is visible).
 */
export class StarField {
  readonly mesh: Mesh<BoxGeometry, ShaderMaterial>

  constructor() {
    this.mesh = new Mesh(
      new BoxGeometry(2, 2, 2),
      new ShaderMaterial({
        name: 'StarField',
        uniforms: { uStars: { value: null }, uIntensity: { value: 1 } },
        vertexShader: /* glsl */ `
          varying vec3 vDir;
          void main() {
            vDir = position;
            // Rotate with the camera only (no translation): infinitely far away.
            vec4 clip = projectionMatrix * vec4(mat3(viewMatrix) * position, 1.0);
            gl_Position = clip.xyww;
          }
        `,
        fragmentShader: /* glsl */ `
          uniform samplerCube uStars;
          uniform float uIntensity;
          varying vec3 vDir;
          void main() {
            gl_FragColor = vec4(textureCube(uStars, normalize(vDir)).rgb * uIntensity, 1.0);
          }
        `,
        side: BackSide,
        depthTest: false,
        depthWrite: false,
      }),
    )
    this.mesh.name = 'starfield'
    this.mesh.frustumCulled = false
    this.mesh.renderOrder = -1000
    this.mesh.layers.set(LAYER.SCENE)
    this.mesh.visible = false // until the texture arrives
  }

  setTexture(texture: Texture): void {
    this.mesh.material.uniforms['uStars']!.value = texture
    this.mesh.visible = true
  }

  setIntensity(intensity: number): void {
    this.mesh.material.uniforms['uIntensity']!.value = intensity
  }

  dispose(): void {
    const tex = this.mesh.material.uniforms['uStars']!.value as Texture | null
    tex?.dispose()
    this.mesh.removeFromParent()
    this.mesh.geometry.dispose()
    this.mesh.material.dispose()
  }
}
