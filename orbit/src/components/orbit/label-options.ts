/** Label groups configurable in the view options. */
export type LabelGroup = 'spacecraft' | 'bodies' | 'stations'

export interface LabelGroupOptions {
  /** Draw this group's labels at all. */
  show: boolean
  /** 3D: keep labels visible (greyed) while the object is behind the Earth. */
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

/** `data-label-occluded` value for a group (see LabelLayer); undefined drops the attribute. */
export function occludedAttr(o: LabelGroupOptions): 'show' | undefined {
  return o.occluded ? 'show' : undefined
}
