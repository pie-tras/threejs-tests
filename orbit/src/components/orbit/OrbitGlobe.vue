<script setup lang="ts">
import { computed, nextTick, onMounted, ref, useTemplateRef, watch } from 'vue'
import type { EphemerisCache } from '../../three/orbit/ephemeris'
import {
  GlobeView,
  type CameraMode,
  type CameraUp,
  type EphemerisStatus,
  type SatelliteSpec,
} from '../../three/orbit/globe-view'
import { LABEL_IDS, type GroundStation } from '../../three/orbit/labels'
import type { SimClock } from '../../three/orbit/sim-clock'
import { useSceneView } from '../../three/vue/useSceneView'
import { occludedAttr, type LabelOptions } from './label-options'
import { moonIcon, moonOctant } from './moon-icons'
import TargetReadout from './TargetReadout.vue'

/**
 * 3D globe: Earth, Moon, Sun and spacecraft in EME2000.
 *
 * Labels (reticle + name) are host markup tagged `data-label`; the view places them
 * every render and hides any without a direct line of sight (behind the Earth),
 * or greys it out when its group is set to show behind the Earth.
 */
const props = defineProps<{
  clock: SimClock
  ephemeris: EphemerisCache
  satellites: readonly SatelliteSpec[]
  stations: readonly GroundStation[]
  targetKey: string | null
  /** Camera mode and the spacecraft it applies to (null: focus Earth). */
  cameraMode: CameraMode
  cameraKey: string | null
  labelOptions: LabelOptions
  cameraUp: CameraUp
  debug: boolean
  stats: boolean
}>()
const emit = defineEmits<{ 'ephemeris-status': [status: EphemerisStatus] }>()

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

function onEphemerisStatus(s: EphemerisStatus): void {
  emit('ephemeris-status', s)
}
function onMoonPhase(phase: number): void {
  octant.value = moonOctant(phase)
}

const container = useTemplateRef<HTMLElement>('container')
const labelLayer = useTemplateRef<HTMLElement>('labelLayer')
const view = useSceneView(
  container,
  (el) =>
    new GlobeView(el, {
      textureBaseUrl: `${import.meta.env.BASE_URL}textures/`,
      ephemeris: props.ephemeris,
      onEphemerisStatus,
      onMoonPhase,
      timeSource: props.clock,
      cameraUp: props.cameraUp,
      debug: props.debug,
      stats: props.stats,
    }),
  (v) => {
    v.setSatellites(props.satellites)
    v.setGroundStations(props.stations)
    v.setTime(props.clock.now())
    v.setCameraMode(props.cameraMode, props.cameraKey)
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
    view.value?.setCameraMode(props.cameraMode, props.cameraKey)
    void nextTick(bindLabels) // label elements re-rendered for the new list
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
  () => [props.cameraMode, props.cameraKey] as const,
  ([mode, key]) => view.value?.setCameraMode(mode, key),
)
watch(
  () => props.cameraUp,
  (up) => view.value?.setCameraUp(up),
)
watch(
  () => props.debug,
  (d) => view.value?.setDebug(d),
)
watch(
  () => props.stats,
  (s) => view.value?.setStats(s),
)
</script>

<template>
  <div class="globe">
    <div ref="container" class="scene-view" />

    <div ref="labelLayer" class="labels">
      <div
        v-show="labelOptions.bodies.show"
        :data-label="LABEL_IDS.sun"
        :data-label-occluded="occludedAttr(labelOptions.bodies)"
        class="label"
      >
        <span class="reticle cross sun-color" />
        <span class="tag"><span class="text">Sun</span></span>
      </div>
      <div
        v-show="labelOptions.bodies.show"
        :data-label="LABEL_IDS.moon"
        :data-label-occluded="occludedAttr(labelOptions.bodies)"
        class="label"
        :title="`Moon · ${moon.name}`"
      >
        <span class="reticle box moon-color" />
        <span class="tag"><span class="text">Moon</span></span>
      </div>
      <div
        v-for="s in stationLabels"
        v-show="labelOptions.stations.show"
        :key="s.id"
        :data-label="s.id"
        :data-label-occluded="occludedAttr(labelOptions.stations)"
        class="label station"
      >
        <span class="tag">
          <v-icon icon="mdi-radio-tower" color="light-green-accent-2" size="14" />
          <span class="text">{{ s.name }}</span>
        </span>
      </div>
      <div
        v-for="s in satLabels"
        v-show="labelOptions.spacecraft.show"
        :key="s.id"
        :data-label="s.id"
        :data-label-occluded="occludedAttr(labelOptions.spacecraft)"
        class="label"
        :class="{ target: s.key === targetKey }"
      >
        <span class="reticle box" :style="{ color: s.color }" />
        <span class="tag">
          <span class="text" :style="{ color: s.color }">{{ s.name }}</span>
          <TargetReadout :clock="clock" :ephemeris="ephemeris" :track="s.track" />
        </span>
      </div>
    </div>
  </div>
</template>

<style scoped>
.globe {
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
/* The view moves each label's top-left to its point: the reticle is centred on it. */
.label {
  visibility: hidden;
  width: 0;
  height: 0;
  white-space: nowrap;
}
/* Behind the Earth but set to show anyway: greyed, dashed-looking. */
.label[data-occluded] {
  opacity: 0.45;
  filter: grayscale(1);
}
.label[data-occluded] .text {
  font-style: italic;
}
.reticle {
  position: absolute;
  left: -9px;
  top: -9px;
  width: 18px;
  height: 18px;
}
/* Corner brackets: a box that doesn't hide the object inside it. */
.box {
  --c: currentColor;
  background:
    linear-gradient(var(--c), var(--c)) top left / 5px 1.5px,
    linear-gradient(var(--c), var(--c)) top left / 1.5px 5px,
    linear-gradient(var(--c), var(--c)) top right / 5px 1.5px,
    linear-gradient(var(--c), var(--c)) top right / 1.5px 5px,
    linear-gradient(var(--c), var(--c)) bottom left / 5px 1.5px,
    linear-gradient(var(--c), var(--c)) bottom left / 1.5px 5px,
    linear-gradient(var(--c), var(--c)) bottom right / 5px 1.5px,
    linear-gradient(var(--c), var(--c)) bottom right / 1.5px 5px;
  background-repeat: no-repeat;
  filter: drop-shadow(0 0 1px #000);
}
.target .box {
  left: -12px;
  top: -12px;
  width: 24px;
  height: 24px;
}
/* Crosshair with a gap in the middle (the Sun disc stays visible). */
.cross {
  --c: currentColor;
  left: -14px;
  top: -14px;
  width: 28px;
  height: 28px;
  background:
    linear-gradient(var(--c), var(--c)) left center / 9px 1.5px,
    linear-gradient(var(--c), var(--c)) right center / 9px 1.5px,
    linear-gradient(var(--c), var(--c)) center top / 1.5px 9px,
    linear-gradient(var(--c), var(--c)) center bottom / 1.5px 9px;
  background-repeat: no-repeat;
  filter: drop-shadow(0 0 1px #000);
}
.sun-color {
  color: #ffd54f;
}
.moon-color {
  color: #cfd8dc;
}
.tag {
  position: absolute;
  left: 14px;
  top: -9px;
}
.target .tag {
  left: 16px;
  top: -12px;
}
.station .tag {
  left: -7px;
  top: -7px;
}
.tag > .v-icon,
.tag > .text {
  vertical-align: middle;
}
.text {
  margin-left: 3px;
  font-size: 12px;
  font-weight: 500;
  color: #eceff1;
  text-shadow:
    0 0 3px #000,
    0 0 2px #000;
}
</style>
