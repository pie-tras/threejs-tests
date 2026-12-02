<script setup lang="ts">
import OrbitView from '../three/vue/OrbitView.vue'
import { useOrbitWorkspace } from './orbit-workspace'

defineProps<{ stats?: boolean }>()
const ws = useOrbitWorkspace()
</script>

<template>
  <OrbitView
    :clock="ws.clock"
    :ephemeris="ws.ephemeris"
    :oem-client="ws.oemClient"
    :satellites="ws.satellites.value"
    :debug="ws.debug.value"
    :camera-up="ws.cameraUp.value"
    :stats="stats"
    @ephemeris-status="ws.ephemerisStatus.value = $event"
  />
</template>
