<script setup lang="ts">
import type { ImageStats } from '../../three/image/image-stats'
import type { RasterImage } from '../../three/image/raster'
import {
  AUTO_STRETCH_PRESETS,
  autoStretch,
  type CurveKind,
  type StretchParams,
} from '../../three/image/stretch'
import { tidyLevel } from './format'

const props = defineProps<{ image: RasterImage; stats: ImageStats }>()
const stretch = defineModel<StretchParams>({ required: true })

const CURVES: { title: string; value: CurveKind }[] = [
  { title: 'Linear', value: 'linear' },
  { title: 'Square root', value: 'sqrt' },
  { title: 'Log', value: 'log' },
  { title: 'Asinh', value: 'asinh' },
  { title: 'Histogram equalize', value: 'equalize' },
]

function patch(p: Partial<StretchParams>): void {
  stretch.value = { ...stretch.value, ...p }
}

function applyPreset(id: unknown): void {
  const preset = AUTO_STRETCH_PRESETS.find((p) => p.id === id)
  if (!preset) return
  const { black, white } = autoStretch(props.image, props.stats, preset.id)
  patch({ black: tidyLevel(props.image, black), white: tidyLevel(props.image, white) })
}

/** Number fields emit strings; ignore anything that isn't a finite number yet. */
function setLevel(which: 'black' | 'white', value: unknown): void {
  const n = typeof value === 'number' ? value : Number(value)
  if (value === '' || !Number.isFinite(n)) return
  patch(which === 'black' ? { black: n } : { white: n })
}

function setBlack(value: unknown): void {
  setLevel('black', value)
}
function setWhite(value: unknown): void {
  setLevel('white', value)
}
function setStrength(strength: number): void {
  patch({ strength })
}
function setGamma(gamma: number): void {
  patch({ gamma })
}

function selectCurve(v: unknown): void {
  const curve = CURVES.find((c) => c.value === v)
  if (curve) patch({ curve: curve.value })
}
</script>

<template>
  <v-card title="Stretch" prepend-icon="mdi-tune-vertical">
    <v-card-text class="d-flex flex-column ga-3">
      <!-- Never selected (model stays null): each button is a one-shot action. -->
      <v-btn-toggle
        :model-value="null"
        density="compact"
        variant="tonal"
        divided
        class="presets"
        @update:model-value="applyPreset"
      >
        <v-btn v-for="p in AUTO_STRETCH_PRESETS" :key="p.id" :value="p.id" size="small">
          {{ p.label }}
        </v-btn>
      </v-btn-toggle>
      <div class="d-flex ga-2">
        <v-text-field
          :model-value="stretch.black"
          type="number"
          step="any"
          label="Black"
          @update:model-value="setBlack"
        />
        <v-text-field
          :model-value="stretch.white"
          type="number"
          step="any"
          label="White"
          @update:model-value="setWhite"
        />
      </div>
      <v-select
        :model-value="stretch.curve"
        :items="CURVES"
        label="Curve"
        @update:model-value="selectCurve"
      />
      <v-slider
        v-if="stretch.curve === 'log' || stretch.curve === 'asinh'"
        :model-value="stretch.strength"
        :min="1"
        :max="1000"
        :step="1"
        label="Strength"
        @update:model-value="setStrength"
      >
        <template #append>
          <span class="value">{{ stretch.strength }}</span>
        </template>
      </v-slider>
      <v-slider
        :model-value="stretch.gamma"
        :min="0.2"
        :max="5"
        :step="0.05"
        label="Gamma"
        @update:model-value="setGamma"
      >
        <template #append>
          <span class="value">{{ stretch.gamma.toFixed(2) }}</span>
        </template>
      </v-slider>
    </v-card-text>
  </v-card>
</template>

<style scoped>
.presets {
  flex-wrap: wrap;
  height: auto;
}
.value {
  min-width: 3.5ch;
  text-align: right;
  font-variant-numeric: tabular-nums;
}
</style>
