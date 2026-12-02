import { Vector3 } from 'three'

/**
 * Scene units are kilometres so OEM / ANISE output (km, km/s) can be used directly
 * without a scale factor. The world frame is Z-up to match inertial / body-fixed
 * frames (EME2000, ITRF93, ...) — X and Y lie in the equatorial plane.
 */
export const EARTH_RADIUS_KM = 6378.137

/** Mean obliquity of the ecliptic at J2000 (IAU 2006): 84381.406″. */
export const OBLIQUITY_J2000_RAD = ((84381.406 / 3600) * Math.PI) / 180

/** Unit vectors in EME2000. Treat as read-only. */
export const J2000_POLE = Object.freeze(new Vector3(0, 0, 1))
/** Ecliptic north pole (RA 18h, Dec 66.56°): Z rotated by +ε about X. */
export const ECLIPTIC_POLE = Object.freeze(
  new Vector3(0, -Math.sin(OBLIQUITY_J2000_RAD), Math.cos(OBLIQUITY_J2000_RAD)),
)
