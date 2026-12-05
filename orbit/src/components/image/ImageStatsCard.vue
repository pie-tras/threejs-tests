<script setup lang="ts">
import { computed } from 'vue'
import { percentile, type ImageStats } from '../../three/image/image-stats'
import type { PixelInfo } from '../../three/image/image-view'
import type { RasterImage } from '../../three/image/raster'
import { channelNames, formatSample } from './format'

const props = defineProps<{ image: RasterImage; stats: ImageStats; hover: PixelInfo | null }>()
const names = computed(() => channelNames(props.image))
</script>

<template>
  <v-card title="Statistics" prepend-icon="mdi-sigma">
    <v-table density="compact" class="stats">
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
        <tr v-for="(s, c) in stats.channels" :key="c">
          <th>{{ names[c] }}</th>
          <td>{{ formatSample(s.min) }}</td>
          <td>{{ formatSample(s.max) }}</td>
          <td>{{ formatSample(s.mean) }}</td>
          <td>{{ formatSample(s.std) }}</td>
          <td>{{ formatSample(percentile(s, 0.5)) }}</td>
        </tr>
      </tbody>
    </v-table>
    <v-card-text>
      <div class="text-overline">Pixel</div>
      <div v-if="hover" class="pixel">
        ({{ hover.x }}, {{ hover.y }}) = {{ hover.values.map(formatSample).join(', ') }}
      </div>
      <div v-else class="text-medium-emphasis text-body-2">
        Hover the image. Drag to pan, wheel to zoom, double-click to fit.
      </div>
    </v-card-text>
  </v-card>
</template>

<style scoped>
.stats {
  font-size: 0.8rem;
  font-variant-numeric: tabular-nums;
}
.stats th,
.stats td {
  text-align: right !important;
  padding: 0 4px !important;
}
/* Line the outer columns up with the card's text inset. */
.stats tr > :first-child {
  padding-left: 16px !important;
}
.stats tr > :last-child {
  padding-right: 16px !important;
}
.pixel {
  font-family: ui-monospace, monospace;
}
</style>
