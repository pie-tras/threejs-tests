<script setup lang="ts">
import { useTemplateRef, watch } from 'vue'
import type { EphemerisCache } from '../../three/orbit/ephemeris'
import {
  GlobeView,
  type CameraUp,
  type EphemerisStatus,
  type SatelliteSpec,
  type TimeSource,
} from '../../three/orbit/globe-view'
import { useSceneView } from '../../three/vue/useSceneView'

/** 3D globe: Earth, Moon, Sun and spacecraft in EME2000. */
const props = defineProps<{
  clock: TimeSource
  ephemeris: EphemerisCache
  satellites: readonly SatelliteSpec[]
  cameraUp: CameraUp
  debug: boolean
  stats: boolean
}>()
const emit = defineEmits<{ 'ephemeris-status': [status: EphemerisStatus] }>()

const container = useTemplateRef<HTMLElement>('container')
const view = useSceneView(
  container,
  (el) =>
    new GlobeView(el, {
      textureBaseUrl: `${import.meta.env.BASE_URL}textures/`,
      ephemeris: props.ephemeris,
      onEphemerisStatus: (s) => emit('ephemeris-status', s),
      timeSource: props.clock,
      cameraUp: props.cameraUp,
      debug: props.debug,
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
  <div ref="container" class="scene-view" />
</template>
