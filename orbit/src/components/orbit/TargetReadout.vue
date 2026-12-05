<script setup lang="ts">
import type { EphemerisCache } from '../../three/orbit/ephemeris'
import type { SatelliteTrack } from '../../three/orbit/satellite-track'
import type { SimClock } from '../../three/orbit/sim-clock'
import { formatLat, formatLon } from './target-format'
import { useTargetStats } from './useTargetStats'

/** Sub-satellite point (lat / lon) under a spacecraft's scene label; speed and altitude are on the HUD. Leaf: re-renders every sim second. */
const props = defineProps<{ clock: SimClock; ephemeris: EphemerisCache; track: SatelliteTrack }>()
const { stats } = useTargetStats(props.clock, props.ephemeris, () => props.track)
</script>

<template>
  <div v-if="stats" class="target-readout">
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
