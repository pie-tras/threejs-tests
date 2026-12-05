<script setup lang="ts">
import { computed } from 'vue'
import type { SatelliteSpec } from '../../three/orbit/globe-view'

/** Target spacecraft picker (top bar). */
const props = defineProps<{ satellites: readonly SatelliteSpec[]; targetKey: string | null }>()
const emit = defineEmits<{ change: [key: string | null] }>()

/** v-select can't hold a null item value; "None" uses this sentinel instead. */
const NONE = '\u0000none'

const items = computed(() => [
  { title: 'None', subtitle: 'No target', value: NONE, color: '' },
  ...props.satellites.map((s) => ({
    title: s.track.summary.objectName ?? s.track.key,
    subtitle: s.track.key,
    value: s.track.key,
    color: String(s.color),
  })),
])

function select(v: unknown): void {
  emit('change', typeof v === 'string' && v !== NONE ? v : null)
}
</script>

<template>
  <v-select
    :model-value="targetKey ?? NONE"
    :items="items"
    aria-label="Target spacecraft"
    prepend-inner-icon="mdi-target"
    class="target-select"
    @update:model-value="select"
  >
    <template #selection="{ item }">
      <v-icon v-if="item.color" icon="mdi-circle" size="x-small" :color="item.color" class="mr-2" />
      <span class="text-truncate" :class="{ 'text-medium-emphasis': !item.color }">
        {{ item.color ? item.title : 'No target' }}
      </span>
    </template>
    <template #item="{ item, props: itemProps }">
      <v-list-item v-bind="itemProps" :subtitle="item.subtitle">
        <template #prepend>
          <v-icon
            :icon="item.color ? 'mdi-circle' : 'mdi-circle-off-outline'"
            size="x-small"
            :color="item.color || undefined"
          />
        </template>
      </v-list-item>
    </template>
  </v-select>
</template>

<style scoped>
.target-select {
  width: 200px;
  flex: none;
}
</style>
