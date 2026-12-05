<script setup lang="ts">
import { markRaw, ref, shallowRef, toRaw, useTemplateRef, watch } from 'vue'
import { computeImageStats, type ImageStats } from '../../three/image/image-stats'
import { ImageView, type PixelInfo } from '../../three/image/image-view'
import { loadRasterImage, type RasterImage } from '../../three/image/raster'
import { defaultStretch, type StretchParams } from '../../three/image/stretch'
import { useSceneView } from '../../three/vue/useSceneView'
import { describeError } from '../../util/errors'
import { channelNames, sampleType, tidyLevel } from './format'
import HistogramPlot from './HistogramPlot.vue'
import ImageStatsCard from './ImageStatsCard.vue'
import StretchCard from './StretchCard.vue'

/**
 * Image Processor tool: owns the loaded image, its statistics and the display
 * stretch, and the single ImageView scene that shows them.
 *
 * The image and stats are markRaw / shallowRef: sample arrays and histograms are
 * large typed arrays that Vue must not proxy. Statistics are computed once on load
 * and handed to the view.
 */
const SAMPLES = [
  { title: 'Blue Marble (RGB)', value: 'textures/day3600x1800.jpg' },
  { title: 'Elevation (mono)', value: 'textures/elev3600x1800.jpg' },
  { title: 'Night lights (RGB)', value: 'textures/night3600x1800.jpg' },
  { title: 'Specular mask (mono)', value: 'textures/specular3800x1800.jpg' },
] as const
type SampleUrl = (typeof SAMPLES)[number]['value']

const image = shallowRef<RasterImage | null>(null)
const stats = shallowRef<ImageStats | null>(null)
const stretch = ref<StretchParams | null>(null)
const hover = shallowRef<PixelInfo | null>(null)
const loading = ref(false)
const error = ref('')
const sample = ref<SampleUrl>(SAMPLES[0].value)
const logScale = ref(true)
const showStats = ref(false)
const panelOpen = ref(true)
const fileInput = useTemplateRef<HTMLInputElement>('fileInput')

const container = useTemplateRef<HTMLElement>('container')
const view = useSceneView(
  container,
  (el) => new ImageView(el, { onHover: (p) => (hover.value = p), stats: showStats.value }),
)

async function load(source: Blob | string, name: string): Promise<void> {
  loading.value = true
  error.value = ''
  try {
    const img = await loadRasterImage(source, name)
    const s = computeImageStats(img)
    const st = defaultStretch(img, s)
    view.value?.setImage(img, s) // throws if the GPU can't hold it
    view.value?.setStretch(st)
    stats.value = markRaw(s)
    stretch.value = st
    image.value = markRaw(img)
  } catch (e) {
    error.value = `Could not load image: ${describeError(e)}`
  } finally {
    loading.value = false
  }
}

function loadSample(): void {
  const s = SAMPLES.find((x) => x.value === sample.value) ?? SAMPLES[0]
  void load(`${import.meta.env.BASE_URL}${s.value}`, s.title)
}
function selectSample(v: unknown): void {
  const s = SAMPLES.find((x) => x.value === v)
  if (s) sample.value = s.value
}
function onFile(e: Event): void {
  const input = e.currentTarget
  const f = input instanceof HTMLInputElement ? input.files?.[0] : undefined
  if (f) void load(f, f.name)
  if (input instanceof HTMLInputElement) input.value = '' // same file can be re-picked
}

function setLevel(which: 'black' | 'white', v: number): void {
  if (!stretch.value || !image.value) return
  stretch.value[which] = tidyLevel(image.value, v)
}
// Template handlers are plain function references (no inline JS; see eslint.config.ts).
function setBlack(v: number): void {
  setLevel('black', v)
}
function setWhite(v: number): void {
  setLevel('white', v)
}
function setLogScale(v: boolean | null): void {
  logScale.value = v === true
}
function openFilePicker(): void {
  fileInput.value?.click()
}
function fit(): void {
  view.value?.fit()
}
function toggleStats(): void {
  showStats.value = !showStats.value
}
function togglePanel(): void {
  panelOpen.value = !panelOpen.value
}
function clearError(): void {
  error.value = ''
}

watch(
  stretch,
  (s) => {
    if (s) view.value?.setStretch(toRaw(s))
  },
  { deep: true },
)
watch(showStats, (s) => view.value?.setStats(s))
</script>

<template>
  <div class="tool">
    <v-toolbar density="compact" color="surface" border="b" class="px-2">
      <v-select
        :model-value="sample"
        :items="SAMPLES"
        aria-label="Sample image"
        prepend-inner-icon="mdi-image-multiple-outline"
        class="sample mr-2"
        @update:model-value="selectSample"
      />
      <v-btn
        prepend-icon="mdi-download"
        text="Load sample"
        variant="tonal"
        size="small"
        :loading="loading"
        @click="loadSample"
      />
      <v-divider vertical class="mx-3" />
      <v-btn
        prepend-icon="mdi-folder-open-outline"
        text="Open image…"
        variant="tonal"
        size="small"
        :disabled="loading"
        @click="openFilePicker"
      />
      <input
        ref="fileInput"
        type="file"
        accept="image/*"
        aria-label="Open image"
        hidden
        @change="onFile"
      />
      <span v-if="image" class="ml-4 text-body-2 text-medium-emphasis text-truncate">
        {{ image.name }} · {{ image.width }}×{{ image.height }} ·
        {{ image.channels === 1 ? 'mono' : 'RGB' }} {{ sampleType(image) }}
      </span>
      <v-spacer />
      <v-btn
        icon="mdi-fit-to-screen-outline"
        title="Fit (double-click)"
        :disabled="!image"
        @click="fit"
      />
      <v-btn
        :icon="showStats ? 'mdi-speedometer' : 'mdi-speedometer-slow'"
        :title="showStats ? 'Hide performance stats' : 'Show performance stats'"
        @click="toggleStats"
      />
      <v-btn
        :icon="panelOpen ? 'mdi-dock-right' : 'mdi-dock-window'"
        :title="panelOpen ? 'Hide panel' : 'Show panel'"
        @click="togglePanel"
      />
    </v-toolbar>

    <div class="body">
      <div class="scene">
        <div ref="container" class="scene-view" />
        <div v-if="!image" class="placeholder text-medium-emphasis">
          <v-progress-circular v-if="loading" indeterminate color="primary" />
          <span v-else>Load a sample or open an image.</span>
        </div>
        <v-alert
          v-if="error"
          class="error"
          type="error"
          variant="flat"
          density="compact"
          closable
          :text="error"
          @click:close="clearError"
        />
      </div>

      <aside class="panel" :class="{ open: panelOpen }">
        <div class="panel-content">
          <template v-if="image && stats && stretch">
            <v-card title="Histogram" prepend-icon="mdi-chart-histogram">
              <template #append>
                <v-switch :model-value="logScale" label="log" @update:model-value="setLogScale" />
              </template>
              <v-card-text>
                <HistogramPlot
                  :stats="stats"
                  :stretch="stretch"
                  :log-scale="logScale"
                  @update:black="setBlack"
                  @update:white="setWhite"
                />
                <div class="text-caption text-medium-emphasis mt-1">
                  {{ channelNames(image).join(' / ') }} · drag the handles to set black / white
                </div>
              </v-card-text>
            </v-card>
            <v-divider />
            <StretchCard v-model="stretch" :image="image" :stats="stats" />
            <v-divider />
            <ImageStatsCard :image="image" :stats="stats" :hover="hover" />
          </template>
          <v-card v-else title="No image" prepend-icon="mdi-image-off-outline">
            <v-card-text class="text-medium-emphasis">
              Histogram, stretch and statistics appear here once an image is loaded.
            </v-card-text>
          </v-card>
        </div>
      </aside>
    </div>
  </div>
</template>

<style scoped>
.tool {
  display: flex;
  flex-direction: column;
  height: 100%;
}
.sample {
  width: 230px;
  flex: none;
}
.body {
  flex: 1;
  display: flex;
  min-height: 0;
}
.scene {
  position: relative;
  flex: 1;
  min-width: 0;
}
.placeholder {
  position: absolute;
  inset: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  pointer-events: none;
}
.error {
  position: absolute;
  left: 8px;
  right: 8px;
  bottom: 8px;
}
.panel {
  width: 0;
  flex: none;
  overflow: hidden;
  transition: width 250ms ease;
  border-left: thin solid rgba(var(--v-border-color), var(--v-border-opacity));
}
.panel.open {
  width: 380px;
}
.panel-content {
  width: 380px;
  height: 100%;
  overflow-y: auto;
}
</style>
