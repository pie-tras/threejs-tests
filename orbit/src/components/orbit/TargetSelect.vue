<script setup lang="ts">
import { computed } from 'vue'
import type { SatelliteSpec } from '../../three/orbit/globe-view'

/** Target spacecraft picker (top bar). */
const props = defineProps<{ satellites: readonly SatelliteSpec[]; targetKey: string | null }>()
const emit = defineEmits<{ change: [key: string | null] }>()

const items = computed(() =>
  props.satellites.map((s) => ({
    title: s.track.summary.objectName ?? s.track.key,
    subtitle: s.track.key,
    value: s.track.key,
    color: String(s.color),
  })),
)

function select(v: unknown): void {
  emit('change', typeof v === 'string' ? v : null)
}
</script>

<template>
  <v-select
    :model-value="targetKey"
    :items="items"
    :disabled="items.length === 0"
    :placeholder="items.length === 0 ? 'No spacecraft' : 'Target'"
    aria-label="Target spacecraft"
    prepend-inner-icon="mdi-target"
    class="target-select"
    @update:model-value="select"
  >
    <template #selection="{ item }">
      <v-icon icon="mdi-circle" size="x-small" :color="item.color" class="mr-2" />
      <span class="text-truncate">{{ item.title }}</span>
    </template>
    <template #item="{ item, props: itemProps }">
      <v-list-item v-bind="itemProps" :subtitle="item.subtitle">
        <template #prepend>
          <v-icon icon="mdi-circle" size="x-small" :color="item.color" />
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
