/** mdi icon per lunar phase octant (index = round(phase · 8) mod 8). */
export const MOON_ICONS = [
  { icon: 'mdi-moon-new', name: 'New' },
  { icon: 'mdi-moon-waxing-crescent', name: 'Waxing crescent' },
  { icon: 'mdi-moon-first-quarter', name: 'First quarter' },
  { icon: 'mdi-moon-waxing-gibbous', name: 'Waxing gibbous' },
  { icon: 'mdi-moon-full', name: 'Full' },
  { icon: 'mdi-moon-waning-gibbous', name: 'Waning gibbous' },
  { icon: 'mdi-moon-last-quarter', name: 'Last quarter' },
  { icon: 'mdi-moon-waning-crescent', name: 'Waning crescent' },
] as const

export type MoonIcon = (typeof MOON_ICONS)[number]

/** Octant index (0…7) for a phase in [0, 1). */
export function moonOctant(phase: number): number {
  return Math.round(phase * 8) % 8
}

export function moonIcon(octant: number): MoonIcon {
  return MOON_ICONS[octant % MOON_ICONS.length] ?? MOON_ICONS[0]
}
