<script setup lang="ts">
import { ref } from 'vue'
import OrbitRender from './orbit/OrbitRender.vue'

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
    </header>

    <div class="body">
      <aside :class="{ open: sidebarOpen }">
        <p>Sidebar</p>
        <p>Drag the bottom-right corner of the box below to resize it.</p>
        <div class="resizable">
          <OrbitRender v-if="mounted" />
        </div>
      </aside>

      <main :style="{ '--split': `${split}%` }" :class="{ split: showSecond }">
        <section class="pane">
          <OrbitRender v-if="mounted" />
        </section>
        <template v-if="showSecond">
          <div class="divider" @pointerdown.prevent="startDrag" />
          <section class="pane">
            <OrbitRender v-if="mounted" />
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
.body {
  flex: 1;
  display: flex;
  min-height: 0;
}
aside {
  width: 0;
  overflow: hidden;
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
