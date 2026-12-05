import { Vector3 } from 'three'
import { createEphemerisState, type EphemerisCache } from './ephemeris'
import { EarthFixedFrame, ecefToGeodetic, type Geodetic } from './geo'
import { orbitalElements, type OrbitalElements } from './orbit-math'
import { stateAt, type StateSource } from './orbit-state'
import type { SatelliteTrack } from './satellite-track'

/** A spacecraft's state at one instant, ready to display. */
export interface TargetStats {
  timeMs: number
  /** 'data': interpolated OEM state; 'estimated': two-body extrapolation past it. */
  source: StateSource
  /** Height above the WGS84 ellipsoid, km. */
  altitudeKm: number
  /** Inertial (EME2000) speed, km/s. */
  speedKmS: number
  /** Sub-satellite point; null until the Earth's orientation is known. */
  lat: number | null
  lon: number | null
  /** Osculating classical elements; null for a degenerate / radial state. */
  elements: OrbitalElements | null
}

/**
 * Computes TargetStats for a track at given times, loading OEM states and Earth
 * orientation on demand (a miss returns null / no lat-lon and `onLoaded` fires
 * when the data lands, so the caller can recompute).
 *
 * The Earth-fixed frame comes from the shared ephemeris cache: exact at the last
 * evaluated sample and spun at the sidereal rate from there (see EarthFixedFrame),
 * so a cache miss still gives a good sub-point while the chunk loads.
 */
export class TargetStatsCalculator {
  private readonly frame = new EarthFixedFrame()
  private readonly eph = createEphemerisState()
  private loadingTrack: SatelliteTrack | null = null
  private loadingEph = false
  private readonly r = new Vector3()
  private readonly v = new Vector3()
  private readonly fixed = new Vector3()
  private readonly geo: Geodetic = { lon: 0, lat: 0, heightKm: 0 }

  constructor(
    private readonly ephemeris: EphemerisCache | null,
    private readonly onLoaded: () => void,
  ) {}

  compute(track: SatelliteTrack, timeMs: number): TargetStats | null {
    const source = stateAt(track, timeMs, this.r, this.v)
    if (source === null) {
      this.loadTrack(track, timeMs)
      return null
    }
    const haveFrame = this.updateFrame(timeMs)
    // Height barely depends on the spin angle (the ellipsoid is axisymmetric), so
    // without Earth orientation the inertial vector gives a close value.
    const ecef = haveFrame ? this.frame.toFixed(this.r, timeMs, this.fixed) : this.r
    ecefToGeodetic(ecef, this.geo)
    return {
      timeMs,
      source,
      altitudeKm: this.geo.heightKm,
      speedKmS: this.v.length(),
      lat: haveFrame ? this.geo.lat : null,
      lon: haveFrame ? this.geo.lon : null,
      elements: orbitalElements(this.r, this.v),
    }
  }

  private updateFrame(timeMs: number): boolean {
    const cache = this.ephemeris
    if (!cache) return false
    if (cache.evaluate(timeMs, this.eph)) {
      this.frame.setReference(this.eph.earthOrientation, this.eph.timeMs)
    } else if (!this.loadingEph) {
      this.loadingEph = true
      cache
        .load(timeMs)
        .then(this.onLoaded, () => {
          // Lat / lon stay blank (or extrapolated); the views report ephemeris errors.
        })
        .finally(() => (this.loadingEph = false))
    }
    return this.frame.ready
  }

  private loadTrack(track: SatelliteTrack, timeMs: number): void {
    if (this.loadingTrack === track) return
    this.loadingTrack = track
    const t = track.clampTime(timeMs)
    track
      .load(t, t)
      .then(this.onLoaded, (err: unknown) => console.warn(`[TargetStats] ${track.key}`, err))
      .finally(() => {
        if (this.loadingTrack === track) this.loadingTrack = null
      })
  }
}
