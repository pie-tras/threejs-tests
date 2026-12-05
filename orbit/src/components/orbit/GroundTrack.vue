<script setup lang="ts">
import { computed, nextTick, onMounted, ref, useTemplateRef, watch } from 'vue'
import type { EphemerisCache } from '../../three/orbit/ephemeris'
import type { EphemerisStatus } from '../../three/orbit/ephemeris-follower'
import type { LonLat } from '../../three/orbit/geo'
import type { SatelliteSpec } from '../../three/orbit/globe-view'
import { GroundTrackView } from '../../three/orbit/ground-track-view'
import {
  GRATICULE_LATS,
  GRATICULE_LONS,
  LABEL_IDS,
  type GroundStation,
} from '../../three/orbit/labels'
import type { SimClock } from '../../three/orbit/sim-clock'
import { useSceneView } from '../../three/vue/useSceneView'
import type { LabelOptions } from './label-options'
import { moonIcon, moonOctant } from './moon-icons'
import { formatLat, formatLon } from './target-format'
import TargetReadout from './TargetReadout.vue'

/**
 * 2D ground track: day map + night overlay with each spacecraft's sub-satellite
 * track, labelled sub-solar / sub-lunar points, ground stations, and graticule
 * labels pinned to the visible edges.
 *
 * Labels are ordinary Vuetify markup in an overlay layer, tagged `data-label`; the
 * scene positions them every render (LabelLayer), so pan / zoom never re-renders
 * this component.
 */
const props = defineProps<{
  clock: SimClock
  ephemeris: EphemerisCache
  satellites: readonly SatelliteSpec[]
  stations: readonly GroundStation[]
  targetKey: string | null
  labelOptions: LabelOptions
  stats: boolean
}>()
const emit = defineEmits<{ 'ephemeris-status': [status: EphemerisStatus] }>()

const hover = ref<LonLat | null>(null)
const octant = ref(0)
const moon = computed(() => moonIcon(octant.value))

const satLabels = computed(() =>
  props.satellites.map((s) => ({
    id: LABEL_IDS.satellite(s.track.key),
    key: s.track.key,
    track: s.track,
    name: s.track.summary.objectName ?? s.track.key,
    color: String(s.color),
  })),
)
const stationLabels = computed(() =>
  props.stations.map((s) => ({ id: LABEL_IDS.station(s.name), name: s.name })),
)
const latLabels = GRATICULE_LATS.map((d) => ({
  id: LABEL_IDS.lat(d),
  text: d === 0 ? '0°' : formatLat(d).replace('.00', ''),
}))
const lonLabels = GRATICULE_LONS.map((d) => ({
  id: LABEL_IDS.lon(d),
  text: d === 0 ? '0°' : formatLon(d).replace('.00', ''),
}))

function onHover(p: LonLat | null): void {
  hover.value = p
}
function onMoonPhase(phase: number): void {
  octant.value = moonOctant(phase)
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
    v.setGroundStations(props.stations)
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
  () => props.stations,
  (s) => {
    view.value?.setGroundStations(s)
    void nextTick(bindLabels)
  },
)
watch(
  () => props.stats,
  (s) => view.value?.setStats(s),
)

function formatLonLat(p: LonLat): string {
  return `${formatLat(p.lat)}  ${formatLon(p.lon)}`
}

defineExpose({ fit: (): void => view.value?.fit() })
</script>

<template>
  <div class="ground-track">
    <div ref="container" class="scene-view" />

    <div ref="labelLayer" class="labels">
      <div
        v-show="labelOptions.bodies.show"
        :data-label="LABEL_IDS.sun"
        class="label body"
        title="Sub-solar point"
      >
        <v-icon icon="mdi-white-balance-sunny" color="amber-lighten-1" size="22" />
        <span class="text">Sun</span>
      </div>
      <div
        v-show="labelOptions.bodies.show"
        :data-label="LABEL_IDS.moon"
        class="label body"
        :title="`Sub-lunar point · ${moon.name}`"
      >
        <v-icon :icon="moon.icon" color="blue-grey-lighten-4" size="20" />
        <span class="text">Moon</span>
      </div>
      <div v-for="g in latLabels" :key="g.id" :data-label="g.id" class="label grid lat">
        {{ g.text }}
      </div>
      <div v-for="g in lonLabels" :key="g.id" :data-label="g.id" class="label grid lon">
        {{ g.text }}
      </div>
      <div
        v-for="s in stationLabels"
        v-show="labelOptions.stations.show"
        :key="s.id"
        :data-label="s.id"
        class="label station"
      >
        <v-icon icon="mdi-radio-tower" color="light-green-accent-2" size="14" />
        <span class="text">{{ s.name }}</span>
      </div>
      <div
        v-for="s in satLabels"
        v-show="labelOptions.spacecraft.show"
        :key="s.id"
        :data-label="s.id"
        class="label sat"
        :class="{ target: s.key === targetKey }"
      >
        <span class="text" :style="{ color: s.color }">{{ s.name }}</span>
        <TargetReadout :clock="clock" :ephemeris="ephemeris" :track="s.track" />
      </div>
    </div>

    <v-chip v-if="hover" class="hover-readout" size="small" variant="flat" color="surface">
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
.sat.target .text {
  font-size: 13px;
  font-weight: 700;
}
.station {
  /* Tower icon centred on the site. */
  margin: -7px 0 0 -7px;
}
.station .text {
  color: #ccff90;
  font-size: 11px;
}
/* Graticule labels: the view pins them to the visible left / top edges. */
.grid {
  font-size: 10px;
  color: rgba(236, 239, 241, 0.75);
  text-shadow: 0 0 2px #000;
}
.lat {
  margin: -7px 0 0 4px;
}
.lon {
  margin: 3px 0 0 0;
  translate: -50% 0;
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
.hover-readout {
  position: absolute;
  right: 8px;
  bottom: 8px;
  font-family: ui-monospace, monospace;
  font-variant-numeric: tabular-nums;
  pointer-events: none;
  opacity: 0.85;
}
</style>
