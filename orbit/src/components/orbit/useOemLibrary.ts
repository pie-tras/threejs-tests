import { markRaw, ref, shallowRef, type Ref, type ShallowRef } from 'vue'
import type { SatelliteSpec } from '../../three/orbit/globe-view'
import { sanitizeOemKey, type OemClient, type OemSummary } from '../../three/orbit/oem-client'
import { SatelliteTrack } from '../../three/orbit/satellite-track'
import { describeError } from '../../util/errors'

/** Satellite colours, assigned by OEM list order. */
export const SAT_COLORS = ['#ff5252', '#40c4ff', '#69f0ae', '#ffd740', '#e040fb', '#ff9100']

export function satColor(index: number): string {
  return SAT_COLORS[index % SAT_COLORS.length]!
}

export interface OemLibrary {
  readonly oems: Readonly<ShallowRef<readonly OemSummary[]>>
  /** One spec per OEM, with a track shared by every view (each chunk fetched once). */
  readonly satellites: Readonly<ShallowRef<readonly SatelliteSpec[]>>
  readonly error: Readonly<Ref<string>>
  readonly busy: Readonly<Ref<boolean>>
  refresh(): Promise<void>
  /** Upload under `key` (sanitised; defaults to the file name). */
  upload(file: File, key: string): Promise<boolean>
  remove(key: string): Promise<void>
  dismissError(): void
}

/**
 * Uploaded OEMs (API-side, keyed) and the satellite tracks drawn from them.
 *
 * Tracks are markRaw (they hold typed arrays and are polled by the scenes) and kept
 * across refreshes while an OEM's coverage is unchanged, so its loaded states aren't
 * refetched.
 */
export function useOemLibrary(client: OemClient): OemLibrary {
  const oems = shallowRef<readonly OemSummary[]>([])
  const satellites = shallowRef<readonly SatelliteSpec[]>([])
  const error = ref('')
  const busy = ref(false)
  let tracks = new Map<string, SatelliteTrack>()

  function rebuild(list: readonly OemSummary[]): void {
    const next = new Map<string, SatelliteTrack>()
    satellites.value = list.map((summary, i) => {
      const old = tracks.get(summary.key)
      const track =
        old && sameCoverage(old.summary, summary)
          ? old
          : markRaw(new SatelliteTrack({ ...summary }, client))
      next.set(summary.key, track)
      return { track, color: satColor(i) }
    })
    tracks = next
    oems.value = list
  }

  async function refresh(): Promise<void> {
    try {
      rebuild(await client.list())
      error.value = ''
    } catch (e) {
      error.value = `Could not list OEMs: ${describeError(e)}`
    }
  }

  async function upload(file: File, key: string): Promise<boolean> {
    busy.value = true
    try {
      await client.upload(sanitizeOemKey(key !== '' ? key : file.name), await file.text())
      await refresh()
      return true
    } catch (e) {
      error.value = `Upload failed: ${describeError(e)}`
      return false
    } finally {
      busy.value = false
    }
  }

  async function remove(key: string): Promise<void> {
    try {
      await client.remove(key)
    } catch (e) {
      error.value = `Remove failed: ${describeError(e)}`
    }
    await refresh()
  }

  return {
    oems,
    satellites,
    error,
    busy,
    refresh,
    upload,
    remove,
    dismissError: () => (error.value = ''),
  }
}

function sameCoverage(a: OemSummary, b: OemSummary): boolean {
  return a.startMs === b.startMs && a.endMs === b.endMs && a.stateCount === b.stateCount
}
