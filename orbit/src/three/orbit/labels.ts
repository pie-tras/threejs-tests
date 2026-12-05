/**
 * Label ids shared by the orbit views and their hosts. A host renders one element
 * per label tagged `data-label="<id>"` and binds them with `SceneView.bindLabels`;
 * the view positions (and hides) them every render.
 */
export const LABEL_IDS = {
  sun: 'sun',
  moon: 'moon',
  satellite: (key: string): string => `sat:${key}`,
  station: (name: string): string => `gs:${name}`,
  /** Graticule labels on the ground track's visible edges. */
  lat: (deg: number): string => `grid:lat:${deg}`,
  lon: (deg: number): string => `grid:lon:${deg}`,
} as const

/** A ground site on the WGS84 ellipsoid. */
export interface GroundStation {
  name: string
  /** Geodetic latitude, degrees (north positive). */
  lat: number
  /** Longitude, degrees (east positive). */
  lon: number
  /** Height above the ellipsoid, km. Default 0. */
  heightKm?: number
}

/** Ground-track graticule lines (and their edge labels), degrees. */
export const GRATICULE_LATS = [-60, -30, 0, 30, 60] as const
export const GRATICULE_LONS = [-150, -120, -90, -60, -30, 0, 30, 60, 90, 120, 150] as const
