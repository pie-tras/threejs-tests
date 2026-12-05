import { markRaw, onBeforeUnmount, shallowRef, watch, type ShallowRef } from 'vue'
import type { EphemerisCache } from '../../three/orbit/ephemeris'
import type { SatelliteTrack } from '../../three/orbit/satellite-track'
import type { SimClock } from '../../three/orbit/sim-clock'
import { TargetStatsCalculator, type TargetStats } from '../../three/orbit/target-stats'

/**
 * Live TargetStats for a spacecraft, recomputed on every clock tick (whole sim
 * seconds) and when the target changes or its data loads.
 *
 * Like useSimTime, use it in small leaf components: each tick re-renders the reader.
 */
export function useTargetStats(
  clock: SimClock,
  ephemeris: EphemerisCache | null,
  track: () => SatelliteTrack | null,
): { stats: Readonly<ShallowRef<TargetStats | null>> } {
  const stats = shallowRef<TargetStats | null>(null)
  const calc = markRaw(new TargetStatsCalculator(ephemeris, update))

  function update(): void {
    const t = track()
    stats.value = t ? calc.compute(t, clock.now()) : null
  }

  const stop = clock.onTick(update)
  watch(track, update, { immediate: true })
  onBeforeUnmount(stop)
  return { stats }
}
