/** Label groups configurable in the view options. */
export type LabelGroup = 'spacecraft' | 'bodies' | 'stations'

export interface LabelGroupOptions {
  /** Draw this group's labels at all. */
  show: boolean
  /** 3D: keep labels visible (greyed) while the Earth hides the object. */
  occluded: boolean
}

export type LabelOptions = Readonly<Record<LabelGroup, Readonly<LabelGroupOptions>>>

export const LABEL_GROUPS: readonly { group: LabelGroup; title: string }[] = [
  { group: 'spacecraft', title: 'Spacecraft' },
  { group: 'bodies', title: 'Sun & Moon' },
  { group: 'stations', title: 'Ground stations' },
]

export const DEFAULT_LABEL_OPTIONS: LabelOptions = {
  spacecraft: { show: true, occluded: false },
  bodies: { show: true, occluded: false },
  stations: { show: true, occluded: false },
}

/**
 * localStorage key for the label options. Namespaced to this tool and versioned:
 * a COSMOS deployment shares one origin (and storage) between every tool.
 */
const STORAGE_KEY = 'orbit-tool.orbit-view.label-options.v1'

/** Saved options merged over the defaults; defaults if missing / unreadable. */
export function loadLabelOptions(): LabelOptions {
  try {
    const raw = localStorage.getItem(STORAGE_KEY)
    if (raw === null) return DEFAULT_LABEL_OPTIONS
    const saved: unknown = JSON.parse(raw)
    if (typeof saved !== 'object' || saved === null) return DEFAULT_LABEL_OPTIONS
    const out = { ...DEFAULT_LABEL_OPTIONS }
    for (const { group } of LABEL_GROUPS) {
      const g: unknown = (saved as Record<string, unknown>)[group]
      if (typeof g !== 'object' || g === null) continue
      const { show, occluded } = g as Record<string, unknown>
      out[group] = {
        show: typeof show === 'boolean' ? show : DEFAULT_LABEL_OPTIONS[group].show,
        occluded: typeof occluded === 'boolean' ? occluded : DEFAULT_LABEL_OPTIONS[group].occluded,
      }
    }
    return out
  } catch {
    return DEFAULT_LABEL_OPTIONS // storage blocked (privacy mode, sandboxed iframe) or bad JSON
  }
}

export function saveLabelOptions(options: LabelOptions): void {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(options))
  } catch {
    // Not persisted; the options still apply for this session.
  }
}

/** `data-label-occluded` value for a group (see LabelLayer); undefined drops the attribute. */
export function occludedAttr(o: LabelGroupOptions): 'show' | undefined {
  return o.occluded ? 'show' : undefined
}
