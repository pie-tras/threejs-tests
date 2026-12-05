<script setup lang="ts">
import { computed } from 'vue'
import type { EphemerisCache } from '../../three/orbit/ephemeris'
import type { SatelliteTrack } from '../../three/orbit/satellite-track'
import type { SimClock } from '../../three/orbit/sim-clock'
import { elementRows } from './target-format'
import { useTargetStats } from './useTargetStats'

/**
 * Osculating elements of the target spacecraft. A leaf: it
 * re-renders every sim second (see useTargetStats).
 */
const props = defineProps<{
  clock: SimClock
  ephemeris: EphemerisCache
  track: SatelliteTrack
}>()
const { stats } = useTargetStats(props.clock, props.ephemeris, () => props.track)
const rows = computed(() => (stats.value ? elementRows(stats.value) : null))
</script>

<template>
  <div v-if="rows && rows.length > 0">
    <div class="text-overline mb-1">Osculating elements (EME2000)</div>
    <v-table density="compact" class="table">
      <tbody>
        <tr v-for="r in rows" :key="r.label" :title="r.hint">
          <td class="text-medium-emphasis">{{ r.label }}</td>
          <td class="value">{{ r.value }}</td>
        </tr>
      </tbody>
    </v-table>
  </div>
  <div v-else class="text-medium-emphasis text-body-2">Loading states…</div>
</template>

<style scoped>
.table {
  background: transparent;
}
.table td {
  height: 26px !important;
}
.value {
  text-align: right;
  font-family: ui-monospace, monospace;
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
}
</style>
