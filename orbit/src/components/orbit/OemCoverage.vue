<script setup lang="ts">
import { computed } from 'vue'
import type { OemSummary } from '../../three/orbit/oem-client'
import type { SimClock } from '../../three/orbit/sim-clock'
import { formatDuration } from '../../util/time-format'
import { useSimTime } from './useSimTime'

const props = defineProps<{ clock: SimClock; summary: OemSummary }>()
const { timeMs } = useSimTime(props.clock)

const inCoverage = computed(
  () => timeMs.value >= props.summary.startMs && timeMs.value <= props.summary.endMs,
)

/** Outside coverage the renderer shows a two-body estimate from the nearest data. */
const text = computed(() => {
  if (inCoverage.value) return 'OEM data'
  const { startMs, endMs } = props.summary
  const before = timeMs.value < startMs
  const gap = formatDuration(before ? startMs - timeMs.value : timeMs.value - endMs)
  return before
    ? `Estimated — ${gap} before data start (two-body)`
    : `Estimated — ${gap} after data end (two-body)`
})
</script>

<template>
  <span :class="inCoverage ? 'covered' : 'estimated'">{{ text }}</span>
</template>

<style scoped>
.covered {
  color: rgb(var(--v-theme-success));
}
.estimated {
  color: rgb(var(--v-theme-warning));
}
</style>
