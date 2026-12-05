<script setup lang="ts">
import { computed, ref } from 'vue'
import ImagePanel from './app/ImagePanel.vue'
import ImagePane from './app/ImagePane.vue'
import OemPanel from './app/OemPanel.vue'
import OrbitPane from './app/OrbitPane.vue'
import TimeBar from './app/TimeBar.vue'

// --- View selection ------------------------------------------------------------
// Each view type is a pane component bound to its workspace (shared state). Panes
// are rendered through <KeepAlive><component :is>, so switching keeps each view's
// camera, loaded data and GPU resources instead of rebuilding them.
const VIEWS = {
  orbit: { label: 'Orbit', pane: OrbitPane, panel: OemPanel },
  image: { label: 'Image', pane: ImagePane, panel: ImagePanel },
} as const
type ViewId = keyof typeof VIEWS

const mode = ref<ViewId>('orbit')
const current = computed(() => VIEWS[mode.value])
const stats = ref(false)

// --- Layout stress test ------------------------------------------------------------
// Every control here changes a view's container size in a different way, to verify
// the canvas tracks it without stretching or flicker.
const sidebarOpen = ref(true)
const showSecond = ref(false)
const showMini = ref(false)
const mounted = ref(true)
const split = ref(50)

function startDrag(e: PointerEvent): void {
  const divider = e.currentTarget
  const host = divider instanceof HTMLElement ? divider.parentElement : null
  if (!host) return
  const rect = host.getBoundingClientRect()
  const move = (ev: PointerEvent): void => {
    split.value = Math.min(85, Math.max(15, ((ev.clientX - rect.left) / rect.width) * 100))
  }
  const up = (): void => {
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
      <strong>Renderer test</strong>
      <label>
        View
        <select v-model="mode" aria-label="View">
          <option v-for="(v, id) in VIEWS" :key="id" :value="id">{{ v.label }}</option>
        </select>
      </label>
      <span class="sep" />
      <button @click="sidebarOpen = !sidebarOpen">Toggle sidebar (animated)</button>
      <button @click="showSecond = !showSecond">Toggle split view</button>
      <button @click="showMini = !showMini">Toggle mini view</button>
      <button @click="mounted = !mounted">{{ mounted ? 'Unmount' : 'Mount' }}</button>
      <label><input v-model="stats" type="checkbox" /> Stats</label>
    </header>

    <TimeBar v-if="mode === 'orbit'" />

    <div class="body">
      <aside :class="{ open: sidebarOpen }">
        <KeepAlive>
          <component :is="current.panel" />
        </KeepAlive>
        <template v-if="showMini">
          <p class="muted">Drag the bottom-right corner to resize.</p>
          <div class="resizable">
            <KeepAlive v-if="mounted">
              <component :is="current.pane" :stats="stats" />
            </KeepAlive>
          </div>
        </template>
      </aside>

      <main :style="{ '--split': `${split}%` }" :class="{ split: showSecond }">
        <section class="pane">
          <!-- v-if outside KeepAlive: unmounting drops the cache and disposes its views. -->
          <KeepAlive v-if="mounted">
            <component :is="current.pane" :stats="stats" />
          </KeepAlive>
        </section>
        <template v-if="showSecond">
          <div class="divider" @pointerdown.prevent="startDrag" />
          <section class="pane">
            <KeepAlive v-if="mounted">
              <component :is="current.pane" :stats="stats" />
            </KeepAlive>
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
header {
  display: flex;
  gap: 8px;
  align-items: center;
  padding: 8px 12px;
  border-bottom: 1px solid #333;
  flex-wrap: wrap;
}
.sep {
  width: 1px;
  align-self: stretch;
  background: #333;
}
.body {
  flex: 1;
  display: flex;
  min-height: 0;
}
aside {
  width: 0;
  /* x hidden for the width animation; y scrolls when panels grow */
  overflow-x: hidden;
  overflow-y: auto;
  transition: width 300ms ease;
  border-right: 1px solid #333;
  flex-shrink: 0;
}
aside.open {
  width: 340px;
}
aside > * {
  margin: 12px;
}
.muted {
  color: #9a9a9a;
  font-size: 0.85em;
}
.resizable {
  width: 300px;
  height: 200px;
  min-width: 80px;
  min-height: 80px;
  max-width: 316px;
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
