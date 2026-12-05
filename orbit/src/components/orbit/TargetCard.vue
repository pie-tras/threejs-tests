<script setup lang="ts">
import { computed } from 'vue'
import type { EphemerisCache } from '../../three/orbit/ephemeris'
import type { SimClock } from '../../three/orbit/sim-clock'
import TargetStatsTable from './TargetStatsTable.vue'
import type { OemLibrary } from './useOemLibrary'

/** Target spacecraft picker, globe follow toggle and the target's live stats. */
const props = defineProps<{
  library: OemLibrary
  clock: SimClock
  ephemeris: EphemerisCache
  targetKey: string | null
  follow: boolean
  followAvailable: boolean
}>()
const emit = defineEmits<{ 'set-target': [key: string | null]; 'set-follow': [follow: boolean] }>()

const items = computed(() =>
  props.library.satellites.value.map((s) => ({
    title: s.track.summary.objectName ?? s.track.key,
    subtitle: s.track.key,
    value: s.track.key,
    color: String(s.color),
  })),
)
const target = computed(
  () => props.library.satellites.value.find((s) => s.track.key === props.targetKey) ?? null,
)

function selectTarget(v: unknown): void {
  emit('set-target', typeof v === 'string' ? v : null)
}
function setFollow(v: boolean | null): void {
  emit('set-follow', v === true)
}
</script>

<template>
  <v-card title="Target" prepend-icon="mdi-crosshairs-gps">
    <v-card-text class="d-flex flex-column ga-2">
      <v-select
        :model-value="targetKey"
        :items="items"
        :disabled="items.length === 0"
        label="Target spacecraft"
        :placeholder="items.length === 0 ? 'Upload an OEM first' : undefined"
        @update:model-value="selectTarget"
      >
        <template #selection="{ item }">
          <v-icon icon="mdi-circle" size="x-small" :color="item.color" class="mr-2" />
          {{ item.title }}
          <span class="text-medium-emphasis ml-1">({{ item.subtitle }})</span>
        </template>
      </v-select>
      <v-switch
        :model-value="follow"
        :disabled="!target || !followAvailable"
        label="Follow with the 3D camera"
        @update:model-value="setFollow"
      />
      <TargetStatsTable v-if="target" :clock="clock" :ephemeris="ephemeris" :track="target.track" />
    </v-card-text>
  </v-card>
</template>
