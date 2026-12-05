<script setup lang="ts">
import type { CameraMode } from '../../three/orbit/globe-view'

/** 3D camera mode buttons: focus Earth / focus target / track target. */
defineProps<{ mode: CameraMode; disabled: boolean }>()
const emit = defineEmits<{ change: [mode: CameraMode] }>()

const MODES: { value: CameraMode; icon: string; title: string }[] = [
  { value: 'earth', icon: 'mdi-earth', title: 'Focus Earth' },
  { value: 'focus', icon: 'mdi-crosshairs-gps', title: 'Focus target spacecraft' },
  {
    value: 'track',
    icon: 'mdi-satellite-uplink',
    title: 'Track target spacecraft (camera above it, facing Earth)',
  },
]

function select(v: unknown): void {
  if (v === 'earth' || v === 'focus' || v === 'track') emit('change', v)
}
</script>

<template>
  <v-btn-toggle
    :model-value="mode"
    :disabled="disabled"
    mandatory
    color="primary"
    variant="outlined"
    divided
    @update:model-value="select"
  >
    <v-btn v-for="m in MODES" :key="m.value" :value="m.value" :title="m.title" class="mode-btn">
      <v-icon :icon="m.icon" size="20" />
    </v-btn>
  </v-btn-toggle>
</template>

<style scoped>
.mode-btn {
  min-width: 42px !important;
  padding: 0 8px !important;
}
</style>
