<script setup lang="ts">
import { onBeforeUnmount, onMounted, useTemplateRef, watch } from 'vue'
import type { EphemerisCache } from './ephemeris'
import { OrbitRenderer, type CameraUp, type EphemerisStatus } from './three-orbit'

const props = withDefaults(
  defineProps<{
    /** Displayed time, UTC Unix ms. */
    time?: number
    /** Ephemeris data source; share one instance across views. Pass a markRaw()'d object. */
    ephemeris?: EphemerisCache
    textureBaseUrl?: string
    maxPixelRatio?: number
    /** Show the frame-debug overlay. */
    debug?: boolean
    /** Show the performance overlay (Stats + renderer.info). */
    stats?: boolean
    /** Screen-up pole: 'ecliptic' (default) or 'equatorial'. View only. */
    cameraUp?: CameraUp
  }>(),
  {
    time: undefined,
    ephemeris: undefined,
    textureBaseUrl: `${import.meta.env.BASE_URL}textures/`,
    maxPixelRatio: 2,
    debug: false,
    stats: false,
    cameraUp: 'ecliptic',
  },
)

const emit = defineEmits<{
  'ephemeris-status': [status: EphemerisStatus]
}>()

const container = useTemplateRef<HTMLDivElement>('container')

// Deliberately a plain variable, not ref()/reactive(): Vue's deep proxies on three.js
// objects break identity checks and tank performance. Three state stays outside Vue.
let renderer: OrbitRenderer | null = null

onMounted(() => {
  if (!container.value) return
  renderer = new OrbitRenderer(container.value, {
    textureBaseUrl: props.textureBaseUrl,
    maxPixelRatio: props.maxPixelRatio,
    ephemeris: props.ephemeris,
    onEphemerisStatus: (status) => emit('ephemeris-status', status),
    debug: props.debug,
    stats: props.stats,
    cameraUp: props.cameraUp,
  })
  if (props.time !== undefined) renderer.setTime(props.time)
})

watch(
  () => props.time,
  (time) => {
    if (time !== undefined) renderer?.setTime(time)
  },
)

watch(
  () => props.debug,
  (debug) => renderer?.setDebug(debug),
)

watch(
  () => props.stats,
  (stats) => renderer?.setStats(stats),
)

watch(
  () => props.cameraUp,
  (up) => renderer?.setCameraUp(up),
)

onBeforeUnmount(() => {
  renderer?.dispose()
  renderer = null
})
</script>

<template>
  <!-- Size this element from the parent; the canvas fills it and never affects layout. -->
  <div ref="container" class="orbit-render" />
</template>

<style scoped>
.orbit-render {
  position: relative;
  width: 100%;
  height: 100%;
  /* Allow shrinking inside flex/grid parents (default min-size is auto). */
  min-width: 0;
  min-height: 0;
  overflow: hidden;
}
</style>
