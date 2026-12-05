import {
  computed,
  markRaw,
  ref,
  shallowRef,
  type ComputedRef,
  type Ref,
  type ShallowRef,
} from 'vue'
import { describeError } from './errors'
import { EphemerisCache, HttpEphemerisSource } from '../three/orbit/ephemeris'
import { OemClient, type OemSummary } from '../three/orbit/oem-client'
import type { CameraUp, EphemerisStatus, SatelliteSpec } from '../three/orbit/orbit-view'
import { SimClock } from '../three/orbit/sim-clock'

/** Satellite colours, assigned by OEM list order. */
export const SAT_COLORS = ['#ff5252', '#40c4ff', '#69f0ae', '#ffd740', '#e040fb', '#ff9100']

/**
 * Orbit test-app state shared by every orbit pane and panel (module singleton).
 *
 * The clock, ephemeris cache and OEM client are markRaw: views poll / call them,
 * and Vue must not proxy them. Nothing here changes per clock tick (ticking text
 * lives in ClockText / OemCoverage) so components reading it don't re-render every
 * frame.
 */
export interface OrbitWorkspace {
  readonly clock: SimClock
  readonly ephemeris: EphemerisCache
  readonly oemClient: OemClient
  readonly ephemerisStatus: ShallowRef<EphemerisStatus>
  readonly debug: Ref<boolean>
  readonly cameraUp: Ref<CameraUp>
  readonly oems: Ref<OemSummary[]>
  readonly oemError: Ref<string>
  readonly satellites: ComputedRef<SatelliteSpec[]>
  refreshOems(): Promise<void>
}

function createOrbitWorkspace(): OrbitWorkspace {
  const clock = markRaw(new SimClock())
  const ephemeris = markRaw(new EphemerisCache(new HttpEphemerisSource('/api')))
  const oemClient = markRaw(new OemClient('/api'))

  const ephemerisStatus = shallowRef<EphemerisStatus>({ state: 'idle' })
  const debug = ref(false)
  const cameraUp = ref<CameraUp>('ecliptic')

  const oems = ref<OemSummary[]>([])
  const oemError = ref('')
  const satellites = computed<SatelliteSpec[]>(() =>
    oems.value.map((summary, i) => ({ summary, color: SAT_COLORS[i % SAT_COLORS.length]! })),
  )

  async function refreshOems(): Promise<void> {
    try {
      oems.value = await oemClient.list()
      oemError.value = ''
    } catch (e) {
      oemError.value = `Could not list OEMs: ${describeError(e)}`
    }
  }

  return {
    clock,
    ephemeris,
    oemClient,
    ephemerisStatus,
    debug,
    cameraUp,
    oems,
    oemError,
    satellites,
    refreshOems,
  }
}

let workspace: OrbitWorkspace | null = null

export function useOrbitWorkspace(): OrbitWorkspace {
  return (workspace ??= createOrbitWorkspace())
}
