<script setup lang="ts">
import type { CameraMode } from '../../three/orbit/globe-view'

/** 3D camera mode buttons: focus Earth / focus target / track target. */
defineProps<{ mode: CameraMode; disabled: boolean }>()
const emit = defineEmits<{ change: [mode: CameraMode] }>()

const MODES: { value: CameraMode; icon: string; text: string; title: string }[] = [
  { value: 'earth', icon: 'mdi-earth', text: 'Earth', title: 'Focus Earth' },
  { value: 'focus', icon: 'mdi-crosshairs-gps', text: 'Focus', title: 'Focus target spacecraft' },
  {
    value: 'track',
    icon: 'mdi-satellite-uplink',
    text: 'Track',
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
    <v-btn
      v-for="m in MODES"
      :key="m.value"
      :value="m.value"
      :title="m.title"
      :prepend-icon="m.icon"
      :text="m.text"
      class="mode-btn"
    />
  </v-btn-toggle>
</template>

<style scoped>
.mode-btn {
  padding: 0 10px !important;
  text-transform: none;
  letter-spacing: normal;
}
</style>
