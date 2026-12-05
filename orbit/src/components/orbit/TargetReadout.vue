<script setup lang="ts">
import type { EphemerisCache } from '../../three/orbit/ephemeris'
import type { SatelliteTrack } from '../../three/orbit/satellite-track'
import type { SimClock } from '../../three/orbit/sim-clock'
import { formatKm, formatKmh, formatLat, formatLon } from './target-format'
import { useTargetStats } from './useTargetStats'

/** Altitude / speed / sub-point under a spacecraft's scene label. Leaf: re-renders every sim second. */
const props = defineProps<{ clock: SimClock; ephemeris: EphemerisCache; track: SatelliteTrack }>()
const { stats } = useTargetStats(props.clock, props.ephemeris, () => props.track)
</script>

<template>
  <div v-if="stats" class="target-readout">
    <div>ALT {{ formatKm(stats.altitudeKm) }}</div>
    <div>SPD {{ formatKmh(stats.speedKmS) }}</div>
    <div>LAT {{ formatLat(stats.lat) }}</div>
    <div>LON {{ formatLon(stats.lon) }}</div>
  </div>
</template>

<style scoped>
.target-readout {
  margin-top: 1px;
  padding: 1px 5px;
  border-radius: 3px;
  background: rgba(0, 0, 0, 0.55);
  font-family: ui-monospace, monospace;
  font-size: 11px;
  line-height: 1.35;
  font-variant-numeric: tabular-nums;
  color: #eceff1;
}
</style>
