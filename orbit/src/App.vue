<script setup lang="ts">
import { computed, markRaw, onBeforeUnmount, onMounted, ref } from 'vue'
import OrbitRender from './orbit/OrbitRender.vue'
import { EphemerisCache, HttpEphemerisSource } from './orbit/ephemeris'
import { SimClock } from './orbit/sim-clock'
import { OemClient, sanitizeOemKey, type OemSummary } from './orbit/oem-client'
import type { CameraUp, EphemerisStatus, SatelliteSpec } from './orbit/three-orbit'
import { DEBUG_COLORS } from './orbit/three-debug'

// --- Time -------------------------------------------------------------------
// The clock lives at app level and is pushed into every view as a plain number.
// One ephemeris cache is shared by all views (served by ../anise-util via /api).
// markRaw: the clock is handed to the renderers, which poll it every frame.
const clock = markRaw(new SimClock())
const ephemeris = markRaw(new EphemerisCache(new HttpEphemerisSource('/api')))
const oemClient = markRaw(new OemClient('/api'))

const timeMs = ref(clock.nowSecond())
const live = ref(true)
const playing = ref(true)
const rate = ref(1)
const editTime = ref(toInputValue(timeMs.value))
const ephemerisStatus = ref<EphemerisStatus>({ state: 'idle' })
const debug = ref(false)
const stats = ref(false)
const cameraUp = ref<CameraUp>('ecliptic')

const hex = (c: number) => `#${c.toString(16).padStart(6, '0')}`
const debugLegend = [
  { color: hex(DEBUG_COLORS.earth), label: 'Earth spin axis + equator (live)' },
  { color: hex(DEBUG_COLORS.j2000), label: 'J2000 pole (EME2000 Z)' },
  { color: hex(DEBUG_COLORS.ecliptic), label: 'Ecliptic pole + plane (23.44°)' },
  { color: hex(DEBUG_COLORS.sun), label: 'Earth → Sun' },
  { color: hex(DEBUG_COLORS.moonOrbit), label: 'Moon orbit (±½ month)' },
  { color: hex(DEBUG_COLORS.earthOrbit), label: 'Earth orbit (±6 h)' },
]

const stopTick = clock.onTick((t) => {
  timeMs.value = t
  live.value = clock.live
})
onBeforeUnmount(() => {
  stopTick()
  clock.dispose()
})

function syncControls() {
  playing.value = clock.playing
  rate.value = clock.rate
  live.value = clock.live
}

function goLive() {
  clock.goLive()
  editTime.value = toInputValue(clock.nowSecond())
  syncControls()
}

function applyEditTime() {
  // The input shows UTC, so parse it as UTC rather than local time.
  const t = Date.parse(`${editTime.value}Z`)
  if (Number.isFinite(t)) clock.set(t)
  syncControls()
}

function togglePlay() {
  if (clock.playing) clock.pause()
  else clock.play()
  syncControls()
}

function changeRate(e: Event) {
  clock.setRate(Number((e.target as HTMLSelectElement).value))
  syncControls()
}

function formatUtc(ms: number): string {
  return `${new Date(ms).toISOString().slice(0, 19).replace('T', ' ')} UTC`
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

// --- OEMs ---------------------------------------------------------------------
// Uploaded to the API (held in memory there under a key), then drawn by every view.
const SAT_COLORS = ['#ff5252', '#40c4ff', '#69f0ae', '#ffd740', '#e040fb', '#ff9100']

const oems = ref<OemSummary[]>([])
const oemFile = ref<File | null>(null)
const oemKey = ref('')
const oemBusy = ref(false)
const oemError = ref('')

const satellites = computed<SatelliteSpec[]>(() =>
  oems.value.map((summary, i) => ({ summary, color: SAT_COLORS[i % SAT_COLORS.length]! })),
)

async function refreshOems() {
  try {
    oems.value = await oemClient.list()
    oemError.value = ''
  } catch (e) {
    oemError.value = `Could not list OEMs: ${e instanceof Error ? e.message : e}`
  }
}
onMounted(refreshOems)

function onOemFile(e: Event) {
  const file = (e.target as HTMLInputElement).files?.[0] ?? null
  oemFile.value = file
  if (file && !oemKey.value) oemKey.value = sanitizeOemKey(file.name)
}

async function uploadOem() {
  if (!oemFile.value) return
  oemBusy.value = true
  try {
    const key = sanitizeOemKey(oemKey.value || oemFile.value.name)
    await oemClient.upload(key, await oemFile.value.text())
    oemKey.value = ''
    oemError.value = ''
    await refreshOems()
  } catch (e) {
    oemError.value = `Upload failed: ${e instanceof Error ? e.message : e}`
  } finally {
    oemBusy.value = false
  }
}

async function removeOem(key: string) {
  try {
    await oemClient.remove(key)
  } catch (e) {
    oemError.value = `Remove failed: ${e instanceof Error ? e.message : e}`
  }
  await refreshOems()
}

function goToOem(o: OemSummary) {
  clock.set(o.startMs)
  syncControls()
}

const inCoverage = (o: OemSummary) => timeMs.value >= o.startMs && timeMs.value <= o.endMs
/** Coverage status; outside it the marker is a two-body estimate from the nearest data. */
function coverageText(o: OemSummary): string {
  if (inCoverage(o)) return 'OEM data'
  const before = timeMs.value < o.startMs
  const gap = formatDuration(before ? o.startMs - timeMs.value : timeMs.value - o.endMs)
  return before
    ? `Estimated — ${gap} before data start (two-body)`
    : `Estimated — ${gap} after data end (two-body)`
}

function formatDuration(ms: number): string {
  const s = Math.round(ms / 1000)
  if (s < 60) return `${s} s`
  if (s < 3600) return `${Math.floor(s / 60)} min ${s % 60} s`
  if (s < 86_400) return `${Math.floor(s / 3600)} h ${Math.floor((s % 3600) / 60)} min`
  const d = s / 86_400
  return d < 365 ? `${d.toFixed(1)} d` : `${(d / 365.25).toFixed(2)} y`
}

// --- Layout stress test -------------------------------------------------------

// Test harness: every control here changes the renderer's container size in a
// different way, to verify the canvas tracks it without stretching or flicker.
const sidebarOpen = ref(true)
const showSecond = ref(false)
const mounted = ref(true)
const split = ref(50)

function startDrag(e: PointerEvent) {
  const host = (e.currentTarget as HTMLElement).parentElement
  if (!host) return
  const rect = host.getBoundingClientRect()
  const move = (ev: PointerEvent) => {
    split.value = Math.min(85, Math.max(15, ((ev.clientX - rect.left) / rect.width) * 100))
  }
  const up = () => {
    window.removeEventListener('pointermove', move)
    window.removeEventListener('pointerup', up)
  }
  window.addEventListener('pointermove', move)
  window.addEventListener('pointerup', up)
}
</script>

<template>
  <div class="app">
    <header>
      <strong>Orbit renderer test</strong>
      <button @click="sidebarOpen = !sidebarOpen">Toggle sidebar (animated)</button>
      <button @click="showSecond = !showSecond">Toggle split view</button>
      <button @click="mounted = !mounted">{{ mounted ? 'Unmount' : 'Mount' }}</button>
      <label>
        View up
        <select v-model="cameraUp">
          <option value="ecliptic">Ecliptic</option>
          <option value="equatorial">Equatorial (J2000)</option>
        </select>
      </label>
      <label><input v-model="stats" type="checkbox" /> Stats</label>
      <label><input v-model="debug" type="checkbox" /> Debug axes</label>
      <ul v-if="debug" class="legend">
        <li v-for="item in debugLegend" :key="item.label">
          <span class="swatch" :style="{ background: item.color }" />{{ item.label }}
        </li>
      </ul>
    </header>

    <div class="timebar">
      <time class="clock" :datetime="new Date(timeMs).toISOString()">{{ formatUtc(timeMs) }}</time>
      <span v-if="live" class="live">LIVE</span>
      <button @click="togglePlay">{{ playing ? 'Pause' : 'Play' }}</button>
      <select :value="rate" @change="changeRate">
        <option :value="1">1×</option>
        <option :value="60">60×</option>
        <option :value="600">600×</option>
        <option :value="3600">3600×</option>
      </select>
      <form class="set-time" @submit.prevent="applyEditTime">
        <input v-model="editTime" type="datetime-local" step="1" aria-label="Time (UTC)" />
        <span>UTC</span>
        <button type="submit">Set</button>
      </form>
      <button :disabled="live" @click="goLive">Now</button>
      <span class="status" :class="ephemerisStatus.state">{{ statusText(ephemerisStatus) }}</span>
    </div>

    <div class="body">
      <aside :class="{ open: sidebarOpen }">
        <section class="oem-panel">
          <h3>OEMs</h3>
          <form @submit.prevent="uploadOem">
            <input type="file" accept=".oem,.txt" @change="onOemFile" />
            <div class="row">
              <input v-model="oemKey" placeholder="key (from filename)" aria-label="OEM key" />
              <button type="submit" :disabled="!oemFile || oemBusy">
                {{ oemBusy ? 'Uploading…' : 'Upload' }}
              </button>
            </div>
          </form>
          <p v-if="oemError" class="oem-error">{{ oemError }}</p>
          <p v-if="oems.length" class="muted oem-key">
            Solid: OEM data (± ½ orbit) · Dashed: two-body orbit propagated from the current state
          </p>
          <ul class="oem-list">
            <li v-for="(o, i) in oems" :key="o.key">
              <div class="row">
                <span class="swatch" :style="{ background: SAT_COLORS[i % SAT_COLORS.length] }" />
                <strong>{{ o.key }}</strong>
                <span class="muted">{{ o.objectName ?? '' }} {{ o.objectId }}</span>
              </div>
              <div class="muted">
                {{ formatUtc(o.startMs) }} → {{ formatUtc(o.endMs) }} · {{ o.stateCount }} states
              </div>
              <div class="row">
                <span :class="inCoverage(o) ? 'covered' : 'estimated'">
                  {{ coverageText(o) }}
                </span>
                <button @click="goToOem(o)">Go to start</button>
                <button @click="removeOem(o.key)">Remove</button>
              </div>
            </li>
          </ul>
        </section>
        <p>Drag the bottom-right corner of the box below to resize it.</p>
        <div class="resizable">
          <OrbitRender
            v-if="mounted"
            :clock="clock"
            :ephemeris="ephemeris"
            :debug="debug"
            :stats="stats"
            :camera-up="cameraUp"
            :oem-client="oemClient"
            :satellites="satellites"
            @ephemeris-status="ephemerisStatus = $event"
          />
        </div>
      </aside>

      <main :style="{ '--split': `${split}%` }" :class="{ split: showSecond }">
        <section class="pane">
          <OrbitRender
            v-if="mounted"
            :clock="clock"
            :ephemeris="ephemeris"
            :debug="debug"
            :stats="stats"
            :camera-up="cameraUp"
            :oem-client="oemClient"
            :satellites="satellites"
            @ephemeris-status="ephemerisStatus = $event"
          />
        </section>
        <template v-if="showSecond">
          <div class="divider" @pointerdown.prevent="startDrag" />
          <section class="pane">
            <OrbitRender
              v-if="mounted"
              :clock="clock"
              :ephemeris="ephemeris"
              :debug="debug"
              :stats="stats"
              :camera-up="cameraUp"
              :oem-client="oemClient"
              :satellites="satellites"
              @ephemeris-status="ephemerisStatus = $event"
            />
          </section>
        </template>
      </main>
    </div>
  </div>
</template>

<style>
html,
body,
#app {
  margin: 0;
  height: 100%;
  font-family: system-ui, sans-serif;
  background: #111;
  color: #ddd;
}
</style>

<style scoped>
.app {
  display: flex;
  flex-direction: column;
  height: 100%;
}
.oem-panel h3 {
  margin: 0 0 6px;
  font-size: 1em;
}
.oem-panel form,
.oem-list li {
  display: flex;
  flex-direction: column;
  gap: 4px;
}
.oem-panel .row {
  display: flex;
  gap: 6px;
  align-items: center;
  flex-wrap: wrap;
}
.oem-panel input:not([type='file']) {
  flex: 1;
  min-width: 0;
}
.oem-list {
  list-style: none;
  padding: 0;
  margin: 8px 0 0;
  display: flex;
  flex-direction: column;
  gap: 10px;
  font-size: 0.85em;
}
.muted {
  color: #9a9a9a;
}
.estimated {
  color: #ffcc80;
}
.covered {
  color: #69f0ae;
}
.oem-list .swatch {
  width: 10px;
  height: 10px;
  margin: 0;
  border-radius: 50%;
}
.oem-key {
  font-size: 0.8em;
  margin: 6px 0 0;
}
.oem-error {
  color: #ef9a9a;
  font-size: 0.85em;
  margin: 4px 0 0;
}
.legend {
  display: flex;
  gap: 12px;
  margin: 0;
  padding: 0;
  list-style: none;
  font-size: 0.85em;
  flex-wrap: wrap;
}
.swatch {
  display: inline-block;
  width: 14px;
  height: 3px;
  margin-right: 5px;
  vertical-align: middle;
}
.timebar {
  display: flex;
  gap: 8px;
  align-items: center;
  padding: 6px 12px;
  border-bottom: 1px solid #333;
  flex-wrap: wrap;
}
.clock {
  font-family: ui-monospace, monospace;
  font-size: 1.1em;
  font-variant-numeric: tabular-nums;
  min-width: 23ch;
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
header {
  display: flex;
  gap: 8px;
  align-items: center;
  padding: 8px 12px;
  border-bottom: 1px solid #333;
  flex-wrap: wrap;
}
.body {
  flex: 1;
  display: flex;
  min-height: 0;
}
aside {
  width: 0;
  /* x hidden for the width animation; y scrolls when the OEM list grows */
  overflow-x: hidden;
  overflow-y: auto;
  transition: width 300ms ease;
  border-right: 1px solid #333;
  flex-shrink: 0;
}
aside.open {
  width: 320px;
}
aside > * {
  margin: 12px;
}
.resizable {
  width: 280px;
  height: 200px;
  min-width: 80px;
  min-height: 80px;
  max-width: 296px;
  resize: both;
  overflow: hidden;
  border: 1px solid #444;
}
main {
  flex: 1;
  min-width: 0;
  display: flex;
}
.pane {
  flex: 1;
  min-width: 0;
}
main.split .pane:first-child {
  flex: 0 0 var(--split);
}
.divider {
  width: 6px;
  cursor: col-resize;
  background: #333;
}
</style>
