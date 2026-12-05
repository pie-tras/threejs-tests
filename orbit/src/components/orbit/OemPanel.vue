<script setup lang="ts">
import { ref } from 'vue'
import { sanitizeOemKey, type OemSummary } from '../../three/orbit/oem-client'
import type { SimClock } from '../../three/orbit/sim-clock'
import { formatUtc } from '../../util/time-format'
import OemCoverage from './OemCoverage.vue'
import { satColor, type OemLibrary } from './useOemLibrary'

const props = defineProps<{ library: OemLibrary; clock: SimClock }>()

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

function goTo(o: OemSummary): void {
  props.clock.set(o.startMs)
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
        @click:close="library.dismissError()"
      />

      <p v-if="library.oems.value.length === 0" class="text-medium-emphasis text-body-2">
        No OEMs uploaded yet.
      </p>
      <p v-else class="text-medium-emphasis text-caption">
        Solid line / dot: OEM data · Dashed line / pale dot: two-body estimate (no drag or
        perturbations)
      </p>
    </v-card-text>

    <v-list v-if="library.oems.value.length > 0" density="compact">
      <v-list-item v-for="(o, i) in library.oems.value" :key="o.key" class="oem">
        <template #prepend>
          <v-icon icon="mdi-circle" size="small" :color="satColor(i)" />
        </template>
        <v-list-item-title>
          {{ o.key }}
          <span class="text-medium-emphasis text-body-2">
            {{ o.objectName ?? '' }} {{ o.objectId }}
          </span>
        </v-list-item-title>
        <div class="text-caption text-medium-emphasis">
          <div>{{ formatUtc(o.startMs) }} →</div>
          <div>{{ formatUtc(o.endMs) }} · {{ o.stateCount }} states</div>
          <OemCoverage :clock="clock" :summary="o" />
        </div>
        <template #append>
          <v-btn
            icon="mdi-skip-previous"
            title="Go to data start"
            size="small"
            variant="text"
            @click="goTo(o)"
          />
          <v-btn
            icon="mdi-delete-outline"
            title="Remove"
            size="small"
            variant="text"
            @click="library.remove(o.key)"
          />
        </template>
      </v-list-item>
    </v-list>
  </v-card>
</template>
