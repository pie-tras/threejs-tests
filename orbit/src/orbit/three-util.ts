import { Line, Material, Mesh, Object3D, Points, Texture, type BufferGeometry } from 'three'

/**
 * Scene units are kilometres so OEM / ANISE output (km, km/s) can be used directly
 * without a scale factor. The world frame is Z-up to match inertial / body-fixed
 * frames (EME2000, ITRF93, ...) — X and Y lie in the equatorial plane.
 */
export const EARTH_RADIUS_KM = 6378.137

/** Dispose every geometry, material and texture reachable from `root`. */
export function disposeObject(root: Object3D): void {
  const geometries = new Set<BufferGeometry>()
  const materials = new Set<Material>()

  root.traverse((obj) => {
    if (obj instanceof Mesh || obj instanceof Line || obj instanceof Points) {
      geometries.add(obj.geometry)
      const mats: Material[] = Array.isArray(obj.material) ? obj.material : [obj.material]
      mats.forEach((m) => materials.add(m))
    }
  })

  geometries.forEach((g) => g.dispose())
  materials.forEach(disposeMaterial)
}

/** Dispose a material and any textures assigned to its properties. */
export function disposeMaterial(material: Material): void {
  for (const value of Object.values(material)) {
    if (value instanceof Texture) value.dispose()
  }
  material.dispose()
}
