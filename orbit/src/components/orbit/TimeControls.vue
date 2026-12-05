<script setup lang="ts">
import { onBeforeUnmount, ref } from 'vue'
import type { SimClock } from '../../three/orbit/sim-clock'
import ClockText from './ClockText.vue'

const props = defineProps<{ clock: SimClock }>()
const clock = props.clock

const RATES = [
  { title: '1×', value: 1 },
  { title: '60×', value: 60 },
  { title: '600×', value: 600 },
  { title: '3600×', value: 3600 },
  { title: '86400×', value: 86_400 },
]

// No per-tick state here (ClockText owns the ticking text), so the controls below
// aren't re-rendered every frame. `live` changes rarely; assigning an unchanged
// value doesn't re-render.
const live = ref(clock.live)
const playing = ref(clock.playing)
const rate = ref(clock.rate)
const stopTick = clock.onTick(() => (live.value = clock.live))
onBeforeUnmount(stopTick)

const setTimeOpen = ref(false)
const editTime = ref('')

function sync(): void {
  playing.value = clock.playing
  rate.value = clock.rate
  live.value = clock.live
}
function togglePlay(): void {
  if (clock.playing) clock.pause()
  else clock.play()
  sync()
}
function changeRate(value: unknown): void {
  if (typeof value === 'number') clock.setRate(value)
  sync()
}
function goLive(): void {
  clock.goLive()
  sync()
}
function openSetTime(open: boolean): void {
  if (open) editTime.value = new Date(clock.nowSecond()).toISOString().slice(0, 19)
  setTimeOpen.value = open
}
function closeSetTime(): void {
  setTimeOpen.value = false
}
function applyEditTime(): void {
  // The field shows UTC, so parse it as UTC rather than local time.
  const t = Date.parse(`${editTime.value}Z`)
  if (Number.isFinite(t)) clock.set(t)
  setTimeOpen.value = false
  sync()
}
</script>

<template>
  <div class="d-flex align-center ga-2">
    <ClockText :clock="clock" />
    <v-chip
      v-if="live"
      color="error"
      size="x-small"
      variant="flat"
      label
      class="font-weight-bold"
      text="LIVE"
    />
    <v-btn
      :icon="playing ? 'mdi-pause' : 'mdi-play'"
      :title="playing ? 'Pause' : 'Play'"
      size="small"
      variant="text"
      @click="togglePlay"
    />
    <v-select
      :model-value="rate"
      :items="RATES"
      aria-label="Time rate"
      prepend-inner-icon="mdi-fast-forward"
      class="rate"
      @update:model-value="changeRate"
    />
    <v-menu
      :model-value="setTimeOpen"
      :close-on-content-click="false"
      location="bottom"
      @update:model-value="openSetTime"
    >
      <template #activator="{ props: activator }">
        <v-btn v-bind="activator" icon="mdi-calendar-clock" title="Set time" size="small" />
      </template>
      <v-card min-width="300" title="Set time (UTC)">
        <v-card-text>
          <v-form @submit.prevent="applyEditTime">
            <v-text-field v-model="editTime" type="datetime-local" step="1" label="UTC" autofocus />
          </v-form>
        </v-card-text>
        <v-card-actions>
          <v-spacer />
          <v-btn text="Cancel" @click="closeSetTime" />
          <v-btn text="Set" color="primary" variant="flat" @click="applyEditTime" />
        </v-card-actions>
      </v-card>
    </v-menu>
    <v-btn
      :disabled="live"
      prepend-icon="mdi-clock-fast"
      text="Now"
      size="small"
      variant="tonal"
      @click="goLive"
    />
  </div>
</template>

<style scoped>
.rate {
  width: 150px;
  flex: none;
}
</style>
