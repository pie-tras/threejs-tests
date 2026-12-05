<script setup lang="ts">
import type { SimClock } from '../../three/orbit/sim-clock'
import { formatUtc } from '../../util/time-format'
import { useSimTime } from './useSimTime'

const props = defineProps<{ clock: SimClock }>()
const { timeMs } = useSimTime(props.clock)
</script>

<template>
  <time class="clock" :datetime="new Date(timeMs).toISOString()">{{ formatUtc(timeMs) }}</time>
</template>

<style scoped>
.clock {
  font-family: ui-monospace, monospace;
  font-size: 1.1em;
  font-variant-numeric: tabular-nums;
  min-width: 23ch;
}
</style>
