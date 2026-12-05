import {
  BufferAttribute,
  DynamicDrawUsage,
  Line,
  type Material,
  Mesh,
  type Object3D,
  Points,
  Texture,
  type BufferGeometry,
} from 'three'

/** Put `root` and everything under it on exactly one layer (layers aren't inherited). */
export function setLayerDeep(root: Object3D, layer: number): void {
  root.traverse((obj) => obj.layers.set(layer))
}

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

/**
 * Update a line's vertices in place, reusing its GPU buffer when the new data fits
 * (lines that change every frame would otherwise allocate a new buffer each time).
 * Grows the buffer geometrically when needed. Hides the line if < 2 points.
 */
export function setLinePositions(line: Line, xyz: ArrayLike<number>, count = xyz.length / 3): void {
  const geometry = line.geometry
  let attr = geometry.getAttribute('position') as BufferAttribute | undefined
  if (!attr || attr.count < count) {
    const capacity = Math.max(count, Math.ceil((attr?.count ?? 0) * 1.5), 16)
    attr = new BufferAttribute(new Float32Array(capacity * 3), 3)
    attr.setUsage(DynamicDrawUsage)
    geometry.setAttribute('position', attr)
  }
  const arr = attr.array as Float32Array
  for (let i = 0; i < count * 3; i++) arr[i] = xyz[i]!
  attr.needsUpdate = true
  geometry.setDrawRange(0, count)
  geometry.computeBoundingSphere()
  line.visible = count >= 2
}
