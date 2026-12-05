<script setup lang="ts">
import { ref } from 'vue'
import ImageProcessor from './components/image/ImageProcessor.vue'
import OrbitView from './components/orbit/OrbitView.vue'

/**
 * Tool shell. Each tab is a self-contained tool that owns its scene and data (one
 * instance each). <KeepAlive> keeps a hidden tool alive — camera, loaded data and
 * GPU resources survive switching tabs; its canvas just stops drawing while hidden.
 */
const TOOLS = {
  orbit: { label: 'Orbit', icon: 'mdi-orbit', component: OrbitView },
  image: { label: 'Image Processor', icon: 'mdi-image-filter-hdr', component: ImageProcessor },
} as const
type ToolId = keyof typeof TOOLS

const tool = ref<ToolId>('orbit')

function isToolId(v: unknown): v is ToolId {
  return typeof v === 'string' && v in TOOLS
}
function selectTool(v: unknown): void {
  if (isToolId(v)) tool.value = v
}
</script>

<template>
  <v-app>
    <v-app-bar density="compact" flat border="b">
      <v-app-bar-title class="flex-grow-0 mr-4">Mission Viewer</v-app-bar-title>
      <v-tabs :model-value="tool" color="primary" @update:model-value="selectTool">
        <v-tab v-for="(t, id) in TOOLS" :key="id" :value="id" :prepend-icon="t.icon">
          {{ t.label }}
        </v-tab>
      </v-tabs>
    </v-app-bar>

    <v-main class="main">
      <KeepAlive>
        <component :is="TOOLS[tool].component" />
      </KeepAlive>
    </v-main>
  </v-app>
</template>

<style scoped>
/* v-main pads itself below the app bar; fixing its height lets tools fill the rest. */
.main {
  height: 100dvh;
}
</style>
