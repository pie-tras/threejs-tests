<script setup lang="ts">
import type { OemSummary } from '../../three/orbit/oem-client'
import type { SimClock } from '../../three/orbit/sim-clock'
import { formatUtc } from '../../util/time-format'
import OemCoverage from './OemCoverage.vue'

const props = defineProps<{ summary: OemSummary; color: string; clock: SimClock }>()
const emit = defineEmits<{ remove: [key: string] }>()

function goToStart(): void {
  props.clock.set(props.summary.startMs)
}
function remove(): void {
  emit('remove', props.summary.key)
}
</script>

<template>
  <v-list-item class="oem">
    <template #prepend>
      <v-icon icon="mdi-circle" size="small" :color="color" />
    </template>
    <v-list-item-title>
      {{ summary.key }}
      <span class="text-medium-emphasis text-body-2">
        {{ summary.objectName ?? '' }} {{ summary.objectId }}
      </span>
    </v-list-item-title>
    <div class="text-caption text-medium-emphasis">
      <div>{{ formatUtc(summary.startMs) }} →</div>
      <div>{{ formatUtc(summary.endMs) }} · {{ summary.stateCount }} states</div>
      <OemCoverage :clock="clock" :summary="summary" />
    </div>
    <template #append>
      <v-btn
        icon="mdi-skip-previous"
        title="Go to data start"
        size="small"
        variant="text"
        @click="goToStart"
      />
      <v-btn icon="mdi-delete-outline" title="Remove" size="small" variant="text" @click="remove" />
    </template>
  </v-list-item>
</template>
