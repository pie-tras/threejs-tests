<script setup lang="ts">
import { computed, markRaw, onBeforeUnmount, onMounted, ref, shallowRef, watch } from 'vue'
import { DEBUG_COLORS } from '../../three/orbit/debug-overlay'
import { EphemerisCache, HttpEphemerisSource } from '../../three/orbit/ephemeris'
import type { CameraMode, CameraUp, EphemerisStatus } from '../../three/orbit/globe-view'
import type { GroundStation } from '../../three/orbit/labels'
import { OemClient } from '../../three/orbit/oem-client'
import { SimClock } from '../../three/orbit/sim-clock'
import { ephemerisStatusText } from './ephemeris-status'
import GroundTrack from './GroundTrack.vue'
import OemPanel from './OemPanel.vue'
import OrbitGlobe from './OrbitGlobe.vue'
import CameraModeToggle from './CameraModeToggle.vue'
import {
  LABEL_GROUPS,
  loadLabelOptions,
  saveLabelOptions,
  type LabelGroup,
  type LabelGroupOptions,
  type LabelOptions,
} from './label-options'
import LabelOptionRow from './LabelOptionRow.vue'
import {
  BLOOM_RANGE,
  EXPOSURE_RANGE,
  isToneMap,
  loadGraphicsOptions,
  saveGraphicsOptions,
  TONE_MAPS,
} from './graphics-options'
import { DEFAULT_HDR_SETTINGS } from '../../three/core/hdr-pipeline'
import type { GraphicsSettings } from '../../three/orbit/globe-view'
import TargetCard from './TargetCard.vue'
import TargetSelect from './TargetSelect.vue'
import TelemetryHud from './TelemetryHud.vue'
import TimeControls from './TimeControls.vue'
import { useOemLibrary } from './useOemLibrary'

/**
 * Orbit tool. Owns the simulation clock, ephemeris cache and OEM library, and
 * shows them in one of two modes: the 3D globe or the 2D ground track. Both modes
 * read the same clock and share the ephemeris / OEM state caches; <KeepAlive> keeps
 * the inactive one (camera, GPU resources) for instant switching.
 *
 * The clock, cache and client are markRaw: the scenes poll them every frame and
 * Vue must not proxy them. Nothing here changes per clock tick (ticking text lives
 * in ClockText / OemCoverage), so this component doesn't re-render every frame.
 */
const API_BASE = '/api'

const clock = markRaw(new SimClock())
const ephemeris = markRaw(new EphemerisCache(new HttpEphemerisSource(API_BASE)))
const library = useOemLibrary(markRaw(new OemClient(API_BASE)))
onMounted(() => void library.refresh())
onBeforeUnmount(() => clock.dispose())

/** Ground stations shown in both modes (view data; edit here). */
const GROUND_STATIONS: readonly GroundStation[] = [
  { name: 'Svalbard', lat: 78.23, lon: 15.39 },
  { name: 'Fairbanks', lat: 64.86, lon: -147.85 },
  { name: 'Wallops', lat: 37.94, lon: -75.46 },
  { name: 'Hartebeesthoek', lat: -25.89, lon: 27.69 },
  { name: 'Troll', lat: -72.01, lon: 2.53 },
  { name: 'McMurdo', lat: -77.85, lon: 166.67 },
]

/**
 * Target spacecraft (telemetry HUD, orbit card, camera modes); null = none. Only
 * shown (not hidden) OEMs can be targets. When the target is removed or hidden it
 * moves to the first shown OEM — or to none when every OEM is hidden, or when the
 * user picked "None".
 */
const targetKey = ref<string | null>(null)
const cameraMode = ref<CameraMode>('earth')
let noneChosen = false
watch(
  library.visibleSatellites,
  (list) => {
    if (targetKey.value !== null && list.some((s) => s.track.key === targetKey.value)) return
    // The target went away (hidden / removed): the camera returns to Earth.
    if (targetKey.value !== null) cameraMode.value = 'earth'
    targetKey.value = noneChosen ? null : (list[0]?.track.key ?? null)
  },
  { immediate: true },
)
const target = computed(
  () => library.visibleSatellites.value.find((s) => s.track.key === targetKey.value) ?? null,
)
function setTarget(key: string | null): void {
  noneChosen = key === null
  targetKey.value = key
}

// Clearing the target (picked None, or hidden / removed) returns the camera to Earth.
watch(target, (t) => {
  if (!t) cameraMode.value = 'earth'
})
function setCameraMode(m: CameraMode): void {
  cameraMode.value = m
}

/**
 * 3D rendering: auto-exposure, exposure (EV; a compensation while auto-exposure is
 * on), bloom, tone curve, atmosphere; saved in localStorage.
 */
const graphics = shallowRef<GraphicsSettings>(loadGraphicsOptions())
function updateGraphics(patch: Partial<GraphicsSettings>): void {
  graphics.value = { ...graphics.value, ...patch }
  saveGraphicsOptions(graphics.value)
}
function setExposure(v: unknown): void {
  if (typeof v === 'number' && Number.isFinite(v)) updateGraphics({ exposureEv: v })
}
function resetExposure(): void {
  updateGraphics({ exposureEv: 0 })
}
function setBloom(v: unknown): void {
  if (typeof v === 'number' && Number.isFinite(v)) updateGraphics({ bloomStrength: v })
}
function resetBloom(): void {
  updateGraphics({ bloomStrength: DEFAULT_HDR_SETTINGS.bloomStrength })
}
function formatBloom(v: number): string {
  return v === 0 ? 'off' : v.toFixed(2)
}
function setAutoExposure(v: boolean | null): void {
  updateGraphics({ autoExposure: v === true })
}
function setAtmosphere(v: boolean | null): void {
  updateGraphics({ atmosphere: v === true })
}
function selectToneMap(v: unknown): void {
  if (isToneMap(v)) updateGraphics({ toneMap: v })
}
function formatEv(v: number): string {
  return `${v > 0 ? '+' : ''}${v.toFixed(2)} EV`
}

const labelOptions = shallowRef<LabelOptions>(loadLabelOptions())
function setLabelOptions(group: LabelGroup, options: LabelGroupOptions): void {
  labelOptions.value = { ...labelOptions.value, [group]: options }
  saveLabelOptions(labelOptions.value)
}

type Mode = 'globe' | 'ground'
const MODES: { title: string; value: Mode; props: { prependIcon: string } }[] = [
  { title: '3D globe', value: 'globe', props: { prependIcon: 'mdi-earth' } },
  { title: 'Ground track', value: 'ground', props: { prependIcon: 'mdi-map-outline' } },
]
const mode = ref<Mode>('globe')
function selectMode(v: unknown): void {
  if (v === 'globe' || v === 'ground') mode.value = v
}

const CAMERA_UPS: { title: string; value: CameraUp }[] = [
  { title: 'Ecliptic north', value: 'ecliptic' },
  { title: 'Equatorial (J2000)', value: 'equatorial' },
]
const cameraUp = ref<CameraUp>('ecliptic')
function selectCameraUp(v: unknown): void {
  if (v === 'ecliptic' || v === 'equatorial') cameraUp.value = v
}

const debug = ref(false)
const stats = ref(false)
const panelOpen = ref(true)
const ephemerisStatus = shallowRef<EphemerisStatus>({ state: 'idle' })

// Template handlers are plain function references (no inline JS; see eslint.config.ts).
function setDebug(v: boolean | null): void {
  debug.value = v === true
}
function setStats(v: boolean | null): void {
  stats.value = v === true
}
function togglePanel(): void {
  panelOpen.value = !panelOpen.value
}
function setEphemerisStatus(s: EphemerisStatus): void {
  ephemerisStatus.value = s
}

const hex = (c: number): string => `#${c.toString(16).padStart(6, '0')}`
const DEBUG_LEGEND = [
  { color: hex(DEBUG_COLORS.earth), label: 'Earth spin axis + equator (live)' },
  { color: hex(DEBUG_COLORS.j2000), label: 'J2000 pole (EME2000 Z)' },
  { color: hex(DEBUG_COLORS.ecliptic), label: 'Ecliptic pole + plane (23.44°)' },
  { color: hex(DEBUG_COLORS.sun), label: 'Earth → Sun' },
  { color: hex(DEBUG_COLORS.moonOrbit), label: 'Moon orbit (±½ month)' },
  { color: hex(DEBUG_COLORS.earthOrbit), label: 'Earth orbit (±6 h)' },
]
</script>

<template>
  <div class="tool">
    <v-toolbar density="compact" color="surface" border="b" class="px-2">
      <v-select
        :model-value="mode"
        :items="MODES"
        aria-label="View mode"
        class="mode mr-3"
        @update:model-value="selectMode"
      />
      <TimeControls :clock="clock" />
      <v-spacer />
      <TargetSelect
        :satellites="library.visibleSatellites.value"
        :target-key="targetKey"
        class="mr-2"
        @change="setTarget"
      />
      <CameraModeToggle
        v-if="mode === 'globe'"
        :mode="cameraMode"
        :disabled="!target"
        class="mr-2"
        @change="setCameraMode"
      />

      <v-menu :close-on-content-click="false" location="bottom end">
        <template #activator="{ props: activator }">
          <v-btn v-bind="activator" icon="mdi-tune-variant" title="View options" />
        </template>
        <v-card min-width="280" title="View options">
          <v-card-text class="d-flex flex-column ga-3">
            <v-select
              :model-value="cameraUp"
              :items="CAMERA_UPS"
              :disabled="mode !== 'globe'"
              label="Screen up (3D)"
              @update:model-value="selectCameraUp"
            />
            <v-switch
              :model-value="debug"
              :disabled="mode !== 'globe'"
              label="Frame debug axes (3D)"
              @update:model-value="setDebug"
            />
            <v-switch
              :model-value="stats"
              label="Performance stats"
              @update:model-value="setStats"
            />
            <div>
              <div class="text-overline">Rendering (3D)</div>
              <v-switch
                :model-value="graphics.autoExposure"
                :disabled="mode !== 'globe'"
                label="Auto exposure"
                title="Adapt to what is in view: stars come out away from the sunlit Earth"
                @update:model-value="setAutoExposure"
              />
              <div
                class="d-flex align-center ga-2"
                :title="
                  graphics.autoExposure
                    ? 'Compensation added to the automatic exposure'
                    : 'Fixed exposure'
                "
              >
                <span class="text-body-2 slider-label">{{
                  graphics.autoExposure ? 'Exp. comp.' : 'Exposure'
                }}</span>
                <v-slider
                  :model-value="graphics.exposureEv"
                  :min="EXPOSURE_RANGE.min"
                  :max="EXPOSURE_RANGE.max"
                  :step="EXPOSURE_RANGE.step"
                  :disabled="mode !== 'globe'"
                  hide-details
                  aria-label="Exposure"
                  @update:model-value="setExposure"
                />
                <v-btn
                  size="small"
                  variant="text"
                  class="ev"
                  :disabled="mode !== 'globe'"
                  :text="formatEv(graphics.exposureEv)"
                  title="Reset to 0 EV"
                  @click="resetExposure"
                />
              </div>
              <div class="d-flex align-center ga-2" title="Glow around bright light (Sun, glints)">
                <span class="text-body-2 slider-label">Bloom</span>
                <v-slider
                  :model-value="graphics.bloomStrength"
                  :min="BLOOM_RANGE.min"
                  :max="BLOOM_RANGE.max"
                  :step="BLOOM_RANGE.step"
                  :disabled="mode !== 'globe'"
                  hide-details
                  aria-label="Bloom strength"
                  @update:model-value="setBloom"
                />
                <v-btn
                  size="small"
                  variant="text"
                  class="ev"
                  :disabled="mode !== 'globe'"
                  :text="formatBloom(graphics.bloomStrength)"
                  title="Reset bloom"
                  @click="resetBloom"
                />
              </div>
              <v-switch
                :model-value="graphics.atmosphere"
                :disabled="mode !== 'globe'"
                label="Atmosphere"
                @update:model-value="setAtmosphere"
              />
              <v-select
                :model-value="graphics.toneMap"
                :items="TONE_MAPS"
                :disabled="mode !== 'globe'"
                label="Tone curve"
                @update:model-value="selectToneMap"
              />
            </div>
            <div>
              <div class="text-overline">Labels</div>
              <v-table density="compact" class="label-options">
                <thead>
                  <tr>
                    <th />
                    <th>Show</th>
                    <th
                      title="3D: keep showing labels, greyed out, while the Earth hides the object"
                    >
                      Occluded
                    </th>
                  </tr>
                </thead>
                <tbody>
                  <LabelOptionRow
                    v-for="g in LABEL_GROUPS"
                    :key="g.group"
                    :group="g.group"
                    :title="g.title"
                    :options="labelOptions[g.group]"
                    :occluded-available="mode === 'globe'"
                    @change="setLabelOptions"
                  />
                </tbody>
              </v-table>
            </div>
          </v-card-text>
        </v-card>
      </v-menu>
      <v-btn
        :icon="panelOpen ? 'mdi-dock-right' : 'mdi-dock-window'"
        :title="panelOpen ? 'Hide panel' : 'Show panel'"
        @click="togglePanel"
      />
    </v-toolbar>

    <div class="body">
      <div class="scene">
        <KeepAlive>
          <OrbitGlobe
            v-if="mode === 'globe'"
            :clock="clock"
            :ephemeris="ephemeris"
            :satellites="library.visibleSatellites.value"
            :stations="GROUND_STATIONS"
            :target-key="targetKey"
            :camera-mode="cameraMode"
            :camera-key="target?.track.key ?? null"
            :label-options="labelOptions"
            :graphics="graphics"
            :camera-up="cameraUp"
            :debug="debug"
            :stats="stats"
            @ephemeris-status="setEphemerisStatus"
          />
          <GroundTrack
            v-else
            :clock="clock"
            :ephemeris="ephemeris"
            :satellites="library.visibleSatellites.value"
            :stations="GROUND_STATIONS"
            :target-key="targetKey"
            :label-options="labelOptions"
            :stats="stats"
            @ephemeris-status="setEphemerisStatus"
          />
        </KeepAlive>

        <TelemetryHud
          v-if="target"
          :key="target.track.key"
          class="hud"
          :clock="clock"
          :ephemeris="ephemeris"
          :track="target.track"
          :name="target.track.summary.objectName ?? target.track.key"
          :color="String(target.color)"
        />
        <v-chip
          v-if="ephemerisStatus.state !== 'idle'"
          class="overlay status"
          size="small"
          variant="flat"
          :color="ephemerisStatus.state === 'error' ? 'error' : 'surface'"
          :prepend-icon="ephemerisStatus.state === 'error' ? 'mdi-alert' : 'mdi-database-clock'"
          :text="ephemerisStatusText(ephemerisStatus)"
        />
        <v-card v-if="debug && mode === 'globe'" class="overlay legend" density="compact">
          <v-card-text class="py-2">
            <div v-for="item in DEBUG_LEGEND" :key="item.label" class="text-caption">
              <span class="swatch" :style="{ background: item.color }" />{{ item.label }}
            </div>
          </v-card-text>
        </v-card>
      </div>

      <aside class="panel" :class="{ open: panelOpen }">
        <div class="panel-content">
          <TargetCard
            v-if="target"
            :target="target"
            :clock="clock"
            :ephemeris="ephemeris"
            class="mb-2"
          />
          <OemPanel
            :library="library"
            :clock="clock"
            :target-key="targetKey"
            @set-target="setTarget"
          />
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
.mode {
  width: 190px;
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
.overlay {
  position: absolute;
  left: 8px;
  opacity: 0.9;
}
.status {
  bottom: 8px;
  max-width: calc(100% - 16px);
}
.legend {
  top: 8px;
}
.hud {
  position: absolute;
  top: 0;
  left: 50%;
  transform: translateX(-50%);
}
.slider-label {
  width: 64px;
  flex: none;
}
.ev {
  min-width: 84px;
  font-variant-numeric: tabular-nums;
  text-transform: none;
}
.label-options {
  background: transparent;
}
.label-options th,
.label-options td {
  padding: 0 4px !important;
}
.swatch {
  display: inline-block;
  width: 14px;
  height: 3px;
  margin-right: 6px;
  vertical-align: middle;
}
/* Width animates on toggle: the canvas tracks it every frame (resize stress). */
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
