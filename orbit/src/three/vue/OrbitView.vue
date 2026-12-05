<script setup lang="ts">
import { toRaw, useTemplateRef, watch } from 'vue'
import type { EphemerisCache } from '../orbit/ephemeris'
import type { OemClient } from '../orbit/oem-client'
import {
  OrbitView,
  type CameraUp,
  type EphemerisStatus,
  type SatelliteSpec,
  type TimeSource,
} from '../orbit/orbit-view'
import { useSceneView } from './useSceneView'

const props = withDefaults(
  defineProps<{
    /** Displayed time, UTC Unix ms. Ignored when `clock` is given. */
    time?: number
    /** Clock polled every frame for smooth motion (markRaw'd SimClock). Wins over `time`. */
    clock?: TimeSource
    /** Ephemeris data source; share one instance across views (markRaw'd). */
    ephemeris?: EphemerisCache
    textureBaseUrl?: string
    maxPixelRatio?: number
    /** Show the frame-debug overlay. */
    debug?: boolean
    /** Show the performance overlay (Stats + renderer.info). */
    stats?: boolean
    /** Screen-up pole: 'ecliptic' (default) or 'equatorial'. View only. */
    cameraUp?: CameraUp
    /** OEM API client (markRaw'd); needed for `satellites`. */
    oemClient?: OemClient
    /** Spacecraft to draw from uploaded OEMs. */
    satellites?: SatelliteSpec[]
  }>(),
  // Optional props without a default stay `T | undefined` (an Option). Giving them
  // `undefined` as a default would make Vue type them as always present.
  {
    textureBaseUrl: `${import.meta.env.BASE_URL}textures/`,
    maxPixelRatio: 2,
    debug: false,
    stats: false,
    cameraUp: 'ecliptic',
    satellites: () => [],
  },
)

const emit = defineEmits<{
  'ephemeris-status': [status: EphemerisStatus]
}>()

const container = useTemplateRef<HTMLElement>('container')

const view = useSceneView(
  container,
  (el) =>
    new OrbitView(el, {
      textureBaseUrl: props.textureBaseUrl,
      maxPixelRatio: props.maxPixelRatio,
      ephemeris: props.ephemeris,
      onEphemerisStatus: (status) => emit('ephemeris-status', status),
      debug: props.debug,
      stats: props.stats,
      cameraUp: props.cameraUp,
      oemClient: props.oemClient,
      timeSource: props.clock,
    }),
  (v) => {
    if (props.oemClient) v.setSatellites(rawSatellites())
    if (props.clock) v.setTime(props.clock.now())
    else if (props.time !== undefined) v.setTime(props.time)
  },
)

watch(
  () => props.time,
  (time) => {
    if (time !== undefined && !props.clock) view.value?.setTime(time)
  },
)
watch(
  () => props.clock,
  (clock) => view.value?.setTimeSource(clock ?? null),
)
watch(
  () => props.debug,
  (debug) => view.value?.setDebug(debug),
)
watch(
  () => props.stats,
  (stats) => view.value?.setStats(stats),
)
watch(
  () => props.cameraUp,
  (up) => view.value?.setCameraUp(up),
)

// Plain copies: the view keeps these, and must not hold Vue proxies.
function rawSatellites(): SatelliteSpec[] {
  return toRaw(props.satellites).map((s) => ({ ...toRaw(s), summary: { ...toRaw(s.summary) } }))
}
watch(
  () => props.satellites,
  () => {
    if (props.oemClient) view.value?.setSatellites(rawSatellites())
  },
  { deep: true },
)
</script>

<template>
  <div ref="container" class="scene-view" />
</template>
