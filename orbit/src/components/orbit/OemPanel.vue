<script setup lang="ts">
import { ref } from 'vue'
import { sanitizeOemKey } from '../../three/orbit/oem-client'
import type { SimClock } from '../../three/orbit/sim-clock'
import OemListItem from './OemListItem.vue'
import { satColor, type OemLibrary } from './useOemLibrary'

const props = defineProps<{ library: OemLibrary; clock: SimClock; targetKey: string | null }>()
const emit = defineEmits<{ 'set-target': [key: string] }>()

function setTarget(key: string): void {
  emit('set-target', key)
}

const file = ref<File | null>(null)
const key = ref('')

function onFile(value: unknown): void {
  const f = value instanceof File ? value : Array.isArray(value) ? value[0] : undefined
  file.value = f instanceof File ? f : null
  if (file.value && key.value === '') key.value = sanitizeOemKey(file.value.name)
}

async function upload(): Promise<void> {
  if (!file.value) return
  if (await props.library.upload(file.value, key.value)) {
    file.value = null
    key.value = ''
  }
}
</script>

<template>
  <v-card title="Spacecraft" subtitle="CCSDS OEM ephemerides" prepend-icon="mdi-satellite-variant">
    <v-card-text class="d-flex flex-column ga-2">
      <v-form class="d-flex flex-column ga-2" @submit.prevent="upload">
        <v-file-input
          :model-value="file"
          accept=".oem,.txt"
          label="OEM file"
          prepend-icon=""
          prepend-inner-icon="mdi-paperclip"
          @update:model-value="onFile"
        />
        <div class="d-flex ga-2 align-center">
          <v-text-field v-model="key" label="Key" placeholder="from file name" />
          <v-btn
            type="submit"
            color="primary"
            variant="flat"
            prepend-icon="mdi-upload"
            :disabled="!file"
            :loading="library.busy.value"
            text="Upload"
          />
        </div>
      </v-form>

      <v-alert
        v-if="library.error.value"
        type="error"
        variant="tonal"
        density="compact"
        closable
        :text="library.error.value"
        @click:close="library.dismissError"
      />

      <p v-if="library.oems.value.length === 0" class="text-medium-emphasis text-body-2">
        No OEMs uploaded yet.
      </p>
      <div v-else class="text-medium-emphasis text-caption">
        <div>Solid line / dot: OEM data</div>
        <div>Dashed line / pale dot: two-body estimate (no drag or perturbations)</div>
        <div>Ground track: one orbit back (faint) to one ahead, brightest at the spacecraft</div>
        <div>
          Click an OEM to make it the target; the eye hides it (hidden OEMs can't be targets)
        </div>
      </div>
    </v-card-text>

    <v-list v-if="library.oems.value.length > 0" density="compact">
      <OemListItem
        v-for="(o, i) in library.oems.value"
        :key="o.key"
        :summary="o"
        :color="satColor(i)"
        :clock="clock"
        :hidden="library.hidden.value.has(o.key)"
        :target="o.key === targetKey"
        @remove="library.remove"
        @set-hidden="library.setHidden"
        @set-target="setTarget"
      />
    </v-list>
  </v-card>
</template>
