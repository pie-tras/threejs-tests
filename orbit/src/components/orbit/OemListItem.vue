<script setup lang="ts">
import type { OemSummary } from '../../three/orbit/oem-client'
import type { SimClock } from '../../three/orbit/sim-clock'
import { formatUtc } from '../../util/time-format'
import OemCoverage from './OemCoverage.vue'

const props = defineProps<{
  summary: OemSummary
  color: string
  clock: SimClock
  hidden: boolean
  target: boolean
}>()
const emit = defineEmits<{
  remove: [key: string]
  'set-hidden': [key: string, hidden: boolean]
  'set-target': [key: string]
}>()

function goToStart(): void {
  props.clock.set(props.summary.startMs)
}
function toggleHidden(): void {
  emit('set-hidden', props.summary.key, !props.hidden)
}
function makeTarget(): void {
  if (!props.hidden) emit('set-target', props.summary.key)
}
function remove(): void {
  emit('remove', props.summary.key)
}
</script>

<template>
  <v-list-item
    class="oem"
    :class="{ hidden }"
    :active="target"
    :ripple="!hidden"
    @click="makeTarget"
  >
    <template #prepend>
      <v-icon :icon="hidden ? 'mdi-circle-outline' : 'mdi-circle'" size="small" :color="color" />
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
        :icon="hidden ? 'mdi-eye-off-outline' : 'mdi-eye-outline'"
        :title="hidden ? 'Show in views' : 'Hide from views'"
        size="small"
        variant="text"
        @click.stop="toggleHidden"
      />
      <v-btn
        icon="mdi-skip-previous"
        title="Go to data start"
        size="small"
        variant="text"
        @click.stop="goToStart"
      />
      <v-btn
        icon="mdi-delete-outline"
        title="Remove"
        size="small"
        variant="text"
        @click.stop="remove"
      />
    </template>
  </v-list-item>
</template>

<style scoped>
.hidden :deep(.v-list-item-title) {
  opacity: 0.55;
}
</style>
