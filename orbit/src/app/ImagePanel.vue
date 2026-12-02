<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import { percentile } from '../three/image/image-stats'
import {
  AUTO_STRETCH_PRESETS,
  autoStretch,
  tidyValue,
  type AutoStretchPreset,
  type CurveKind,
} from '../three/image/stretch'
import HistogramPlot from './HistogramPlot.vue'
import { IMAGE_SAMPLES, useImageWorkspace, type SampleId } from './image-workspace'

const ws = useImageWorkspace()
const sample = ref<SampleId>('day')
const serverKey = ref('')
onMounted(ws.refreshServerImages)

const timingText = computed(() => {
  const t = ws.timings.value
  if (!t) return ''
  const ms = (v: number) => `${Math.round(v)} ms`
  return t.source === 'server'
    ? `Server: decode ${ms(t.serverDecodeMs ?? 0)}, stats ${ms(t.serverStatsMs ?? 0)} · UI stats 0 ms · ready in ${ms(t.totalMs)}`
    : `Browser: UI-thread stats ${ms(t.uiStatsMs)} · ready in ${ms(t.totalMs)}`
})
const logScale = ref(true)

const CURVES: { id: CurveKind; label: string }[] = [
  { id: 'linear', label: 'Linear' },
  { id: 'sqrt', label: 'Square root' },
  { id: 'log', label: 'Log' },
  { id: 'asinh', label: 'Asinh' },
  { id: 'equalize', label: 'Histogram equalize' },
]

const channelNames = computed(() =>
  ws.image.value?.channels === 1 ? ['Mono'] : ['Red', 'Green', 'Blue'],
)
const sampleType = computed(() => {
  const d = ws.image.value?.data
  return d instanceof Uint8Array ? '8-bit' : d instanceof Uint16Array ? '16-bit' : 'float32'
})
/** Number display: integers for integer data, 4 significant digits otherwise. */
const fmt = (v: number) =>
  !Number.isFinite(v)
    ? '—'
    : Number.isInteger(v) || Math.abs(v) >= 1000
      ? v.toFixed(Number.isInteger(v) ? 0 : 1)
      : v.toPrecision(4)

function onFile(e: Event) {
  const f = (e.target as HTMLInputElement).files?.[0]
  if (f) ws.loadFile(f)
}

/** Round a dragged black / white value to the data's precision. */
function tidy(v: number): number {
  return ws.image.value ? tidyValue(ws.image.value, v) : v
}

function applyPreset(p: AutoStretchPreset) {
  if (!ws.image.value || !ws.stats.value || !ws.stretch.value) return
  Object.assign(ws.stretch.value, autoStretch(ws.image.value, ws.stats.value, p))
}
</script>

<template>
  <section class="panel">
    <h3>Image</h3>
    <div class="row source" role="radiogroup" aria-label="Statistics source">
      Stats:
      <label><input v-model="ws.source.value" type="radio" value="server" /> Server</label>
      <label><input v-model="ws.source.value" type="radio" value="browser" /> Browser</label>
    </div>
    <div class="row">
      <select v-model="sample" aria-label="Sample image">
        <option v-for="s in IMAGE_SAMPLES" :key="s.id" :value="s.id">{{ s.label }}</option>
      </select>
      <button :disabled="ws.loading.value" @click="ws.loadSample(sample)">Load sample</button>
    </div>
    <input
      type="file"
      :accept="ws.source.value === 'server' ? 'image/*,.tif,.tiff' : 'image/*'"
      aria-label="Open image"
      @change="onFile"
    />
    <div v-if="ws.source.value === 'server' && ws.serverImages.value.length" class="row">
      <select v-model="serverKey" aria-label="Images on the server">
        <option value="" disabled>On server…</option>
        <option v-for="i in ws.serverImages.value" :key="i.key" :value="i.key">
          {{ i.key }} ({{ i.width }}×{{ i.height }} {{ i.sampleType }})
        </option>
      </select>
      <button :disabled="!serverKey || ws.loading.value" @click="ws.openServer(serverKey)">
        Open
      </button>
      <button
        :disabled="!serverKey"
        @click="ws.removeServer(serverKey).then(() => (serverKey = ''))"
      >
        Delete
      </button>
    </div>
    <p v-if="ws.loading.value" class="muted">Loading…</p>
    <p v-if="ws.error.value" class="error">{{ ws.error.value }}</p>
    <p v-if="timingText" class="muted timing">{{ timingText }}</p>

    <template v-if="ws.image.value && ws.stats.value && ws.stretch.value">
      <p class="muted">
        {{ ws.image.value.name }} · {{ ws.image.value.width }}×{{ ws.image.value.height }} ·
        {{ channelNames.length === 1 ? 'mono' : 'RGB' }} {{ sampleType }}
      </p>

      <h4>
        Histogram
        <label class="inline"><input v-model="logScale" type="checkbox" /> log</label>
      </h4>
      <HistogramPlot
        :stats="ws.stats.value"
        :stretch="ws.stretch.value"
        :log-scale="logScale"
        @update:black="ws.stretch.value.black = tidy($event)"
        @update:white="ws.stretch.value.white = tidy($event)"
      />

      <h4>Stretch</h4>
      <div class="row presets">
        <button v-for="p in AUTO_STRETCH_PRESETS" :key="p.id" @click="applyPreset(p.id)">
          {{ p.label }}
        </button>
      </div>
      <div class="grid">
        <label for="img-black">Black</label>
        <input id="img-black" v-model.number="ws.stretch.value.black" type="number" step="any" />
        <label for="img-white">White</label>
        <input id="img-white" v-model.number="ws.stretch.value.white" type="number" step="any" />
        <label for="img-curve">Curve</label>
        <select id="img-curve" v-model="ws.stretch.value.curve">
          <option v-for="c in CURVES" :key="c.id" :value="c.id">{{ c.label }}</option>
        </select>
        <template v-if="ws.stretch.value.curve === 'log' || ws.stretch.value.curve === 'asinh'">
          <label for="img-strength">Strength</label>
          <span class="slider">
            <input
              id="img-strength"
              v-model.number="ws.stretch.value.strength"
              type="range"
              min="1"
              max="1000"
              step="1"
            />
            {{ ws.stretch.value.strength }}
          </span>
        </template>
        <label for="img-gamma">Gamma</label>
        <span class="slider">
          <input
            id="img-gamma"
            v-model.number="ws.stretch.value.gamma"
            type="range"
            min="0.2"
            max="5"
            step="0.05"
          />
          {{ ws.stretch.value.gamma.toFixed(2) }}
        </span>
      </div>

      <h4>Statistics</h4>
      <div class="table-scroll">
        <table>
          <thead>
            <tr>
              <th />
              <th>min</th>
              <th>max</th>
              <th>mean</th>
              <th>σ</th>
              <th>median</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="(s, c) in ws.stats.value.channels" :key="c">
              <th>{{ channelNames[c] }}</th>
              <td>{{ fmt(s.min) }}</td>
              <td>{{ fmt(s.max) }}</td>
              <td>{{ fmt(s.mean) }}</td>
              <td>{{ fmt(s.std) }}</td>
              <td>{{ fmt(percentile(s, 0.5)) }}</td>
            </tr>
          </tbody>
        </table>
      </div>

      <h4>Pixel</h4>
      <p v-if="ws.hover.value" class="pixel">
        ({{ ws.hover.value.x }}, {{ ws.hover.value.y }}) =
        {{ ws.hover.value.values.map(fmt).join(', ') }}
      </p>
      <p v-else class="muted">Hover the image. Drag to pan, wheel to zoom, double-click to fit.</p>
    </template>
  </section>
</template>

<style scoped>
h3 {
  margin: 0 0 6px;
  font-size: 1em;
}
h4 {
  margin: 12px 0 4px;
  font-size: 0.9em;
  display: flex;
  justify-content: space-between;
}
.panel {
  display: flex;
  flex-direction: column;
  gap: 6px;
  font-size: 0.9em;
}
.row {
  display: flex;
  gap: 6px;
  align-items: center;
  flex-wrap: wrap;
}
.source label {
  font-weight: normal;
}
.timing {
  font-size: 0.85em;
}
.presets button {
  font-size: 0.85em;
}
.grid {
  display: grid;
  grid-template-columns: auto 1fr;
  gap: 4px 8px;
  align-items: center;
}
.grid input[type='number'],
.grid select {
  min-width: 0;
}
.slider {
  display: flex;
  gap: 6px;
  align-items: center;
  font-variant-numeric: tabular-nums;
}
.slider input {
  flex: 1;
  min-width: 0;
}
.inline {
  font-weight: normal;
}
.table-scroll {
  overflow-x: auto;
}
table {
  border-collapse: collapse;
  font-size: 0.85em;
  font-variant-numeric: tabular-nums;
}
th,
td {
  padding: 1px 4px;
  text-align: right;
}
thead th {
  color: #9a9a9a;
  font-weight: normal;
}
.pixel {
  font-family: ui-monospace, monospace;
  margin: 0;
}
.muted {
  color: #9a9a9a;
  margin: 0;
}
.error {
  color: #ef9a9a;
  margin: 0;
}
</style>
