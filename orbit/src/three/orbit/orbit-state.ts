import type { Vector3 } from 'three'
import { propagateKepler } from './orbit-math'
import type { SatelliteTrack } from './satellite-track'

/** Where a spacecraft state came from. */
export type StateSource = 'data' | 'estimated'

/**
 * Spacecraft state (EME2000 km, km/s) at `timeMs`, from loaded data:
 *   - within OEM coverage: interpolated OEM state ('data')
 *   - outside: two-body propagation from the nearest coverage edge ('estimated')
 * Returns null when the needed chunk isn't loaded yet (call `track.load`) or the
 * orbit can't be extrapolated.
 */
export function stateAt(
  track: SatelliteTrack,
  timeMs: number,
  outR: Vector3,
  outV: Vector3,
): StateSource | null {
  const tRef = track.clampTime(timeMs)
  if (!track.evaluate(tRef, outR, outV)) return null
  if (tRef === timeMs) return 'data'
  return propagateKepler(outR, outV, (timeMs - tRef) / 1000, outR, outV) ? 'estimated' : null
}
