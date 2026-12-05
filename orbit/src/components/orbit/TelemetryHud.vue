<script setup lang="ts">
import { computed } from 'vue'
import type { EphemerisCache } from '../../three/orbit/ephemeris'
import type { SatelliteTrack } from '../../three/orbit/satellite-track'
import type { SimClock } from '../../three/orbit/sim-clock'
import { useTargetStats } from './useTargetStats'

/**
 * On-canvas telemetry for the target spacecraft (broadcast style): speed, altitude
 * and sub-satellite point, large and centred over the scene. A leaf: it re-renders
 * every sim second (see useTargetStats).
 */
const props = defineProps<{
  clock: SimClock
  ephemeris: EphemerisCache
  track: SatelliteTrack
  name: string
  color: string
}>()
const { stats } = useTargetStats(props.clock, props.ephemeris, () => props.track)

const int = new Intl.NumberFormat('en-US', { maximumFractionDigits: 0 })
const one = new Intl.NumberFormat('en-US', { minimumFractionDigits: 1, maximumFractionDigits: 1 })
const DASH = '—'

const fields = computed(() => {
  const s = stats.value
  const angle = (v: number | null, pos: string, neg: string): [string, string] =>
    v === null ? [DASH, ''] : [`${Math.abs(v).toFixed(2)}°`, v >= 0 ? pos : neg]
  return [
    { label: 'Speed', value: s ? int.format(s.speedKmS * 3600) : DASH, unit: 'km/h' },
    { label: 'Altitude', value: s ? one.format(s.altitudeKm) : DASH, unit: 'km' },
    { label: 'Latitude', ...pair(angle(s?.lat ?? null, 'N', 'S')) },
    { label: 'Longitude', ...pair(angle(s?.lon ?? null, 'E', 'W')) },
  ]
})
function pair([value, unit]: [string, string]): { value: string; unit: string } {
  return { value, unit }
}
</script>

<template>
  <div class="hud" :style="{ '--accent': color }">
    <div class="head">
      <span class="name">{{ name }}</span>
      <span
        v-if="stats"
        class="source"
        :class="stats.source"
        :title="stats.source === 'data' ? 'Interpolated OEM state' : 'Two-body extrapolation'"
      >
        {{ stats.source === 'data' ? 'OEM DATA' : 'ESTIMATE' }}
      </span>
    </div>
    <div class="fields">
      <div v-for="f in fields" :key="f.label" class="field">
        <div class="label">{{ f.label }}</div>
        <div class="value">
          {{ f.value }}<span class="unit">{{ f.unit }}</span>
        </div>
      </div>
    </div>
  </div>
</template>

<style scoped>
.hud {
  padding: 6px 18px 8px;
  border-top: 2px solid var(--accent);
  border-radius: 0 0 6px 6px;
  background: linear-gradient(rgba(8, 10, 14, 0.78), rgba(8, 10, 14, 0.5));
  backdrop-filter: blur(3px);
  color: #eceff1;
  pointer-events: none;
  user-select: none;
}
.head {
  display: flex;
  justify-content: center;
  align-items: baseline;
  gap: 10px;
  margin-bottom: 2px;
}
.name {
  font-size: 12px;
  font-weight: 600;
  letter-spacing: 0.14em;
  text-transform: uppercase;
  color: var(--accent);
}
.source {
  font-size: 9px;
  font-weight: 600;
  letter-spacing: 0.12em;
}
.source.data {
  color: rgb(var(--v-theme-success));
}
.source.estimated {
  color: rgb(var(--v-theme-warning));
}
.fields {
  display: flex;
  gap: 26px;
}
.field {
  text-align: center;
  min-width: 96px;
}
.label {
  font-size: 9.5px;
  font-weight: 500;
  letter-spacing: 0.16em;
  text-transform: uppercase;
  opacity: 0.65;
}
.value {
  font-family: ui-monospace, 'SFMono-Regular', Menlo, monospace;
  font-size: 21px;
  font-weight: 500;
  line-height: 1.15;
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
}
.unit {
  margin-left: 4px;
  font-size: 11px;
  opacity: 0.65;
}
</style>
