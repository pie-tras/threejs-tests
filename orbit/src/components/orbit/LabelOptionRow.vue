<script setup lang="ts">
import type { LabelGroup, LabelGroupOptions } from './label-options'

/** One row of the label options table: show / show behind Earth. */
const props = defineProps<{
  group: LabelGroup
  title: string
  options: LabelGroupOptions
  occludedAvailable: boolean
}>()
const emit = defineEmits<{ change: [group: LabelGroup, options: LabelGroupOptions] }>()

function setShow(v: unknown): void {
  emit('change', props.group, { ...props.options, show: v === true })
}
function setOccluded(v: unknown): void {
  emit('change', props.group, { ...props.options, occluded: v === true })
}
</script>

<template>
  <tr>
    <td>{{ title }}</td>
    <td>
      <v-checkbox-btn
        :model-value="options.show"
        :aria-label="`Show ${title} labels`"
        @update:model-value="setShow"
      />
    </td>
    <td>
      <v-checkbox-btn
        :model-value="options.occluded"
        :disabled="!options.show || !occludedAvailable"
        :aria-label="`Show ${title} labels behind the Earth`"
        @update:model-value="setOccluded"
      />
    </td>
  </tr>
</template>
