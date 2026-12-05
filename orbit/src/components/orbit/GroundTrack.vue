<script setup lang="ts">
import { ref, useTemplateRef, watch } from 'vue'
import type { EphemerisCache } from '../../three/orbit/ephemeris'
import type { EphemerisStatus, TimeSource } from '../../three/orbit/ephemeris-follower'
import type { LonLat } from '../../three/orbit/geo'
import type { SatelliteSpec } from '../../three/orbit/globe-view'
import { GroundTrackView } from '../../three/orbit/ground-track-view'
import { useSceneView } from '../../three/vue/useSceneView'

/** 2D ground track: day map + night overlay with each spacecraft's sub-satellite track. */
const props = defineProps<{
  clock: TimeSource
  ephemeris: EphemerisCache
  satellites: readonly SatelliteSpec[]
  stats: boolean
}>()
const emit = defineEmits<{ 'ephemeris-status': [status: EphemerisStatus] }>()

const hover = ref<LonLat | null>(null)
const container = useTemplateRef<HTMLElement>('container')
const view = useSceneView(
  container,
  (el) =>
    new GroundTrackView(el, {
      textureBaseUrl: `${import.meta.env.BASE_URL}textures/`,
      ephemeris: props.ephemeris,
      onEphemerisStatus: (s) => emit('ephemeris-status', s),
      onHover: (p) => (hover.value = p),
      timeSource: props.clock,
      stats: props.stats,
    }),
  (v) => {
    v.setSatellites(props.satellites)
    v.setTime(props.clock.now())
  },
)

watch(
  () => props.satellites,
  (s) => view.value?.setSatellites(s),
)
watch(
  () => props.stats,
  (s) => view.value?.setStats(s),
)

function formatLonLat(p: LonLat): string {
  const lat = `${Math.abs(p.lat).toFixed(2)}° ${p.lat >= 0 ? 'N' : 'S'}`
  const lon = `${Math.abs(p.lon).toFixed(2)}° ${p.lon >= 0 ? 'E' : 'W'}`
  return `${lat}  ${lon}`
}

defineExpose({ fit: (): void => view.value?.fit() })
</script>

<template>
  <div class="ground-track">
    <div ref="container" class="scene-view" />
    <v-chip v-if="hover" class="readout" size="small" variant="flat" color="surface">
      {{ formatLonLat(hover) }}
    </v-chip>
  </div>
</template>

<style scoped>
.ground-track {
  position: relative;
  width: 100%;
  height: 100%;
}
.readout {
  position: absolute;
  right: 8px;
  bottom: 8px;
  font-family: ui-monospace, monospace;
  font-variant-numeric: tabular-nums;
  pointer-events: none;
  opacity: 0.85;
}
</style>
