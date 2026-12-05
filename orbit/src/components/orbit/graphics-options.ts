import { DEFAULT_HDR_SETTINGS, type ToneMap } from '../../three/core/hdr-pipeline'
import type { GraphicsSettings } from '../../three/orbit/globe-view'

export const DEFAULT_GRAPHICS: GraphicsSettings = {
  ...DEFAULT_HDR_SETTINGS,
  atmosphere: true,
  autoExposure: true,
}

/** localStorage key (namespaced to this tool; COSMOS tools share an origin). */
const STORAGE_KEY = 'orbit-tool.orbit-view.graphics.v1'

export const TONE_MAPS: readonly { title: string; value: ToneMap }[] = [
  { title: 'Neutral (true colours)', value: 'neutral' },
  { title: 'AgX (filmic, muted)', value: 'agx' },
  { title: 'ACES (contrasty)', value: 'aces' },
]

export const EXPOSURE_RANGE = { min: -4, max: 4, step: 0.25 } as const
export const BLOOM_RANGE = { min: 0, max: 1.5, step: 0.05 } as const

function clamp(v: number, range: { min: number; max: number }): number {
  return Math.min(Math.max(v, range.min), range.max)
}

function isToneMap(v: unknown): v is ToneMap {
  return TONE_MAPS.some((t) => t.value === v)
}

/** Saved graphics settings over the defaults; defaults if missing / unreadable. */
export function loadGraphicsOptions(): GraphicsSettings {
  try {
    const raw = localStorage.getItem(STORAGE_KEY)
    if (raw === null) return { ...DEFAULT_GRAPHICS }
    const saved: unknown = JSON.parse(raw)
    if (typeof saved !== 'object' || saved === null) return { ...DEFAULT_GRAPHICS }
    const { exposureEv, bloomStrength, bloom, toneMap, atmosphere, autoExposure } = saved as Record<
      string,
      unknown
    >
    const finite = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v)
    return {
      exposureEv: finite(exposureEv)
        ? clamp(exposureEv, EXPOSURE_RANGE)
        : DEFAULT_HDR_SETTINGS.exposureEv,
      // `bloom: false` from the earlier on/off switch means strength 0.
      bloomStrength: finite(bloomStrength)
        ? clamp(bloomStrength, BLOOM_RANGE)
        : bloom === false
          ? 0
          : DEFAULT_HDR_SETTINGS.bloomStrength,
      toneMap: isToneMap(toneMap) ? toneMap : DEFAULT_HDR_SETTINGS.toneMap,
      atmosphere: typeof atmosphere === 'boolean' ? atmosphere : DEFAULT_GRAPHICS.atmosphere,
      autoExposure:
        typeof autoExposure === 'boolean' ? autoExposure : DEFAULT_GRAPHICS.autoExposure,
    }
  } catch {
    return { ...DEFAULT_GRAPHICS } // storage blocked or bad JSON
  }
}

export function saveGraphicsOptions(options: GraphicsSettings): void {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(options))
  } catch {
    // Not persisted; the options still apply for this session.
  }
}

export { isToneMap }
