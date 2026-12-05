<script setup lang="ts">
import { onBeforeUnmount, ref } from 'vue'
import { DEBUG_COLORS } from '../three/orbit/debug-overlay'
import type { EphemerisStatus } from '../three/orbit/orbit-view'
import ClockText from './ClockText.vue'
import { useOrbitWorkspace } from './orbit-workspace'

const ws = useOrbitWorkspace()
const clock = ws.clock

// No per-tick state here (ClockText owns the ticking text) so the <select>s below
// aren't re-rendered every frame — that makes an open native dropdown flicker.
// `live` changes rarely; assigning an unchanged value doesn't re-render.
const live = ref(clock.live)
const playing = ref(clock.playing)
const rate = ref(clock.rate)
const editTime = ref(toInputValue(clock.nowSecond()))
const stopTick = clock.onTick(() => (live.value = clock.live))
onBeforeUnmount(stopTick)

const hex = (c: number): string => `#${c.toString(16).padStart(6, '0')}`
const debugLegend = [
  { color: hex(DEBUG_COLORS.earth), label: 'Earth spin axis + equator (live)' },
  { color: hex(DEBUG_COLORS.j2000), label: 'J2000 pole (EME2000 Z)' },
  { color: hex(DEBUG_COLORS.ecliptic), label: 'Ecliptic pole + plane (23.44°)' },
  { color: hex(DEBUG_COLORS.sun), label: 'Earth → Sun' },
  { color: hex(DEBUG_COLORS.moonOrbit), label: 'Moon orbit (±½ month)' },
  { color: hex(DEBUG_COLORS.earthOrbit), label: 'Earth orbit (±6 h)' },
]

function sync(): void {
  playing.value = clock.playing
  rate.value = clock.rate
  live.value = clock.live
}
function goLive(): void {
  clock.goLive()
  editTime.value = toInputValue(clock.nowSecond())
  sync()
}
function applyEditTime(): void {
  // The input shows UTC, so parse it as UTC rather than local time.
  const t = Date.parse(`${editTime.value}Z`)
  if (Number.isFinite(t)) clock.set(t)
  sync()
}
function togglePlay(): void {
  if (clock.playing) clock.pause()
  else clock.play()
  sync()
}
function changeRate(e: Event): void {
  const select = e.currentTarget
  if (select instanceof HTMLSelectElement) clock.setRate(Number(select.value))
  sync()
}
function toInputValue(ms: number): string {
  return new Date(ms).toISOString().slice(0, 19)
}

function statusText(s: EphemerisStatus): string {
  switch (s.state) {
    case 'idle':
      return ''
    case 'loading':
      return 'Loading ephemeris…'
    case 'ready': {
      const fallback = s.earthFrame !== 'ITRF93' || s.moonFrame !== 'MOON_ME'
      return `Ephemeris: DE440 / ${s.earthFrame} / ${s.moonFrame}${fallback ? ' (fallback orientation model)' : ''}`
    }
    case 'error':
      return `Ephemeris unavailable — is anise-util running? (${s.message})`
  }
}
</script>

<template>
  <div class="timebar">
    <ClockText :clock="clock" />
    <span v-if="live" class="live">LIVE</span>
    <button @click="togglePlay">{{ playing ? 'Pause' : 'Play' }}</button>
    <select :value="String(rate)" aria-label="Time rate" @change="changeRate">
      <option value="1">1×</option>
      <option value="60">60×</option>
      <option value="600">600×</option>
      <option value="3600">3600×</option>
    </select>
    <form class="set-time" @submit.prevent="applyEditTime">
      <input v-model="editTime" type="datetime-local" step="1" aria-label="Time (UTC)" />
      <span>UTC</span>
      <button type="submit">Set</button>
    </form>
    <button :disabled="live" @click="goLive">Now</button>
    <label>
      View up
      <select v-model="ws.cameraUp.value">
        <option value="ecliptic">Ecliptic</option>
        <option value="equatorial">Equatorial (J2000)</option>
      </select>
    </label>
    <label><input v-model="ws.debug.value" type="checkbox" /> Debug axes</label>
    <span class="status" :class="ws.ephemerisStatus.value.state">
      {{ statusText(ws.ephemerisStatus.value) }}
    </span>
    <ul v-if="ws.debug.value" class="legend">
      <li v-for="item in debugLegend" :key="item.label">
        <span class="swatch" :style="{ background: item.color }" />{{ item.label }}
      </li>
    </ul>
  </div>
</template>

<style scoped>
.timebar {
  display: flex;
  gap: 8px;
  align-items: center;
  padding: 6px 12px;
  border-bottom: 1px solid #333;
  flex-wrap: wrap;
}
.live {
  background: #c62828;
  color: #fff;
  font-size: 0.75em;
  font-weight: 700;
  padding: 2px 6px;
  border-radius: 3px;
}
.set-time {
  display: flex;
  gap: 4px;
  align-items: center;
}
.status {
  font-size: 0.85em;
  color: #9a9a9a;
}
.status.error {
  color: #ef9a9a;
}
.legend {
  display: flex;
  gap: 12px;
  margin: 0;
  padding: 0;
  list-style: none;
  font-size: 0.85em;
  flex-wrap: wrap;
  flex-basis: 100%;
}
.swatch {
  display: inline-block;
  width: 14px;
  height: 3px;
  margin-right: 5px;
  vertical-align: middle;
}
</style>
