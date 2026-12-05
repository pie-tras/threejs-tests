<script setup lang="ts">
import { computed, nextTick, onMounted, ref, useTemplateRef, watch } from 'vue'
import type { EphemerisCache } from '../../three/orbit/ephemeris'
import type { EphemerisStatus, TimeSource } from '../../three/orbit/ephemeris-follower'
import type { LonLat } from '../../three/orbit/geo'
import type { SatelliteSpec } from '../../three/orbit/globe-view'
import { GROUND_LABELS, GroundTrackView } from '../../three/orbit/ground-track-view'
import { useSceneView } from '../../three/vue/useSceneView'

/**
 * 2D ground track: day map + night overlay with each spacecraft's sub-satellite
 * track, and labelled sub-solar / sub-lunar points.
 *
 * Labels are ordinary Vuetify markup in an overlay layer, tagged `data-label`; the
 * scene positions them every render (LabelLayer), so pan / zoom never re-renders
 * this component.
 */
const props = defineProps<{
  clock: TimeSource
  ephemeris: EphemerisCache
  satellites: readonly SatelliteSpec[]
  stats: boolean
}>()
const emit = defineEmits<{ 'ephemeris-status': [status: EphemerisStatus] }>()

const hover = ref<LonLat | null>(null)
/** Index into MOON_ICONS (phase octant); changes about every 3.7 days. */
const moonOctant = ref(0)

const MOON_ICONS = [
  { icon: 'mdi-moon-new', name: 'New' },
  { icon: 'mdi-moon-waxing-crescent', name: 'Waxing crescent' },
  { icon: 'mdi-moon-first-quarter', name: 'First quarter' },
  { icon: 'mdi-moon-waxing-gibbous', name: 'Waxing gibbous' },
  { icon: 'mdi-moon-full', name: 'Full' },
  { icon: 'mdi-moon-waning-gibbous', name: 'Waning gibbous' },
  { icon: 'mdi-moon-last-quarter', name: 'Last quarter' },
  { icon: 'mdi-moon-waning-crescent', name: 'Waning crescent' },
] as const
const moon = computed(() => MOON_ICONS[moonOctant.value % MOON_ICONS.length] ?? MOON_ICONS[0])

const satLabels = computed(() =>
  props.satellites.map((s) => ({
    id: GROUND_LABELS.satellite(s.track.key),
    name: s.track.summary.objectName ?? s.track.key,
    color: String(s.color),
  })),
)

function onHover(p: LonLat | null): void {
  hover.value = p
}
function onMoonPhase(phase: number): void {
  moonOctant.value = Math.round(phase * 8) % 8
}
function onEphemerisStatus(s: EphemerisStatus): void {
  emit('ephemeris-status', s)
}

const container = useTemplateRef<HTMLElement>('container')
const labelLayer = useTemplateRef<HTMLElement>('labelLayer')
const view = useSceneView(
  container,
  (el) =>
    new GroundTrackView(el, {
      textureBaseUrl: `${import.meta.env.BASE_URL}textures/`,
      ephemeris: props.ephemeris,
      onEphemerisStatus,
      onHover,
      onMoonPhase,
      timeSource: props.clock,
      stats: props.stats,
    }),
  (v) => {
    v.setSatellites(props.satellites)
    v.setTime(props.clock.now())
  },
)

function bindLabels(): void {
  if (view.value && labelLayer.value) view.value.bindLabels(labelLayer.value)
}
onMounted(bindLabels)

watch(
  () => props.satellites,
  (s) => {
    view.value?.setSatellites(s)
    // Satellite label elements are re-rendered for the new list; rebind them.
    void nextTick(bindLabels)
  },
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

    <div ref="labelLayer" class="labels">
      <div :data-label="GROUND_LABELS.sun" class="label body" title="Sub-solar point">
        <v-icon icon="mdi-white-balance-sunny" color="amber-lighten-1" size="22" />
        <span class="text">Sun</span>
      </div>
      <div
        :data-label="GROUND_LABELS.moon"
        class="label body"
        :title="`Sub-lunar point · ${moon.name}`"
      >
        <v-icon :icon="moon.icon" color="blue-grey-lighten-4" size="20" />
        <span class="text">Moon</span>
      </div>
      <div v-for="s in satLabels" :key="s.id" :data-label="s.id" class="label sat">
        <span class="text" :style="{ color: s.color }">{{ s.name }}</span>
      </div>
    </div>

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
.labels {
  position: absolute;
  inset: 0;
  overflow: hidden;
  pointer-events: none;
}
/* The view moves each label's top-left to its point; the inner layout centres it. */
.label {
  visibility: hidden;
  white-space: nowrap;
}
.label > * {
  vertical-align: middle;
}
.body {
  /* Icon centred on the point, name to its right. */
  margin: -11px 0 0 -11px;
}
.sat {
  /* Name just right of the marker dot. */
  margin: -9px 0 0 8px;
}
.text {
  margin-left: 3px;
  font-size: 12px;
  font-weight: 500;
  text-shadow:
    0 0 3px #000,
    0 0 2px #000;
}
.body .text {
  color: #eceff1;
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
