<script setup lang="ts">
import type { EphemerisCache } from '../../three/orbit/ephemeris'
import type { SatelliteSpec } from '../../three/orbit/globe-view'
import type { SimClock } from '../../three/orbit/sim-clock'
import TargetStatsTable from './TargetStatsTable.vue'

/** Orbit of the target spacecraft (its live state is on the scene's telemetry HUD). */
defineProps<{ target: SatelliteSpec; clock: SimClock; ephemeris: EphemerisCache }>()
</script>

<template>
  <v-card
    :title="target.track.summary.objectName ?? target.track.key"
    subtitle="Target orbit"
    prepend-icon="mdi-orbit"
  >
    <v-card-text>
      <TargetStatsTable :clock="clock" :ephemeris="ephemeris" :track="target.track" />
    </v-card-text>
  </v-card>
</template>
