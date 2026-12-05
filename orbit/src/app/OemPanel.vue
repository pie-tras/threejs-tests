<script setup lang="ts">
import { onMounted, ref } from 'vue'
import { sanitizeOemKey, type OemSummary } from '../three/orbit/oem-client'
import OemCoverage from './OemCoverage.vue'
import { describeError } from './errors'
import { SAT_COLORS, useOrbitWorkspace } from './orbit-workspace'
import { formatUtc } from './time-format'

const ws = useOrbitWorkspace()

const file = ref<File | null>(null)
const key = ref('')
const busy = ref(false)

onMounted(() => void ws.refreshOems())

function onFile(e: Event): void {
  const input = e.currentTarget
  const f = (input instanceof HTMLInputElement ? input.files?.[0] : undefined) ?? null
  file.value = f
  if (f && key.value === '') key.value = sanitizeOemKey(f.name)
}

async function upload(): Promise<void> {
  if (!file.value) return
  busy.value = true
  try {
    const name = key.value !== '' ? key.value : file.value.name
    await ws.oemClient.upload(sanitizeOemKey(name), await file.value.text())
    key.value = ''
    await ws.refreshOems()
  } catch (e) {
    ws.oemError.value = `Upload failed: ${describeError(e)}`
  } finally {
    busy.value = false
  }
}

async function remove(k: string): Promise<void> {
  try {
    await ws.oemClient.remove(k)
  } catch (e) {
    ws.oemError.value = `Remove failed: ${describeError(e)}`
  }
  await ws.refreshOems()
}

function goTo(o: OemSummary): void {
  ws.clock.set(o.startMs)
}
</script>

<template>
  <section class="panel">
    <h3>OEMs</h3>
    <form @submit.prevent="upload">
      <input type="file" accept=".oem,.txt" @change="onFile" />
      <div class="row">
        <input v-model="key" placeholder="key (from filename)" aria-label="OEM key" />
        <button type="submit" :disabled="!file || busy">
          {{ busy ? 'Uploading…' : 'Upload' }}
        </button>
      </div>
    </form>
    <p v-if="ws.oemError.value" class="error">{{ ws.oemError.value }}</p>
    <p v-if="ws.oems.value.length" class="muted note">
      Solid line / dot: OEM data · Dashed line / pale dot: two-body estimate (no drag or
      perturbations)
    </p>
    <ul class="list">
      <li v-for="(o, i) in ws.oems.value" :key="o.key">
        <div class="row">
          <span class="dot" :style="{ background: SAT_COLORS[i % SAT_COLORS.length] }" />
          <strong>{{ o.key }}</strong>
          <span class="muted">{{ o.objectName ?? '' }} {{ o.objectId }}</span>
        </div>
        <div class="muted">
          {{ formatUtc(o.startMs) }} → {{ formatUtc(o.endMs) }} · {{ o.stateCount }} states
        </div>
        <div class="row">
          <OemCoverage :clock="ws.clock" :summary="o" />
          <button @click="goTo(o)">Go to start</button>
          <button @click="remove(o.key)">Remove</button>
        </div>
      </li>
    </ul>
  </section>
</template>

<style scoped>
h3 {
  margin: 0 0 6px;
  font-size: 1em;
}
form,
.list li {
  display: flex;
  flex-direction: column;
  gap: 4px;
}
.row {
  display: flex;
  gap: 6px;
  align-items: center;
  flex-wrap: wrap;
}
input:not([type='file']) {
  flex: 1;
  min-width: 0;
}
.list {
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
.dot {
  width: 10px;
  height: 10px;
  border-radius: 50%;
}
.note {
  font-size: 0.8em;
  margin: 6px 0 0;
}
.error {
  color: #ef9a9a;
  font-size: 0.85em;
  margin: 4px 0 0;
}
</style>
