import { DEFAULT_HDR_SETTINGS, type HdrSettings, type ToneMap } from '../../three/core/hdr-pipeline'

/** localStorage key (namespaced to this tool; COSMOS tools share an origin). */
const STORAGE_KEY = 'orbit-tool.orbit-view.graphics.v1'

export const TONE_MAPS: readonly { title: string; value: ToneMap }[] = [
  { title: 'Neutral (true colours)', value: 'neutral' },
  { title: 'AgX (filmic, muted)', value: 'agx' },
  { title: 'ACES (contrasty)', value: 'aces' },
]

export const EXPOSURE_RANGE = { min: -4, max: 4, step: 0.25 } as const

function isToneMap(v: unknown): v is ToneMap {
  return TONE_MAPS.some((t) => t.value === v)
}

/** Saved graphics settings over the defaults; defaults if missing / unreadable. */
export function loadGraphicsOptions(): HdrSettings {
  try {
    const raw = localStorage.getItem(STORAGE_KEY)
    if (raw === null) return { ...DEFAULT_HDR_SETTINGS }
    const saved: unknown = JSON.parse(raw)
    if (typeof saved !== 'object' || saved === null) return { ...DEFAULT_HDR_SETTINGS }
    const { exposureEv, bloom, toneMap } = saved as Record<string, unknown>
    return {
      exposureEv:
        typeof exposureEv === 'number' && Number.isFinite(exposureEv)
          ? Math.min(Math.max(exposureEv, EXPOSURE_RANGE.min), EXPOSURE_RANGE.max)
          : DEFAULT_HDR_SETTINGS.exposureEv,
      bloom: typeof bloom === 'boolean' ? bloom : DEFAULT_HDR_SETTINGS.bloom,
      toneMap: isToneMap(toneMap) ? toneMap : DEFAULT_HDR_SETTINGS.toneMap,
    }
  } catch {
    return { ...DEFAULT_HDR_SETTINGS } // storage blocked or bad JSON
  }
}

export function saveGraphicsOptions(options: HdrSettings): void {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(options))
  } catch {
    // Not persisted; the options still apply for this session.
  }
}

export { isToneMap }
