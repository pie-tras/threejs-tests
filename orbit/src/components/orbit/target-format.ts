import { EARTH_RADIUS_KM } from '../../three/orbit/frames'
import type { TargetStats } from '../../three/orbit/target-stats'
import { formatDuration } from '../../util/time-format'

const DASH = '—'

const groupKm = new Intl.NumberFormat('en-US', {
  maximumFractionDigits: 1,
  minimumFractionDigits: 1,
})
const groupInt = new Intl.NumberFormat('en-US', { maximumFractionDigits: 0 })

export function formatKm(km: number): string {
  return Number.isFinite(km) ? `${groupKm.format(km)} km` : DASH
}

/** km/s → "27,612 km/h". */
export function formatKmh(kmS: number): string {
  return `${groupInt.format(kmS * 3600)} km/h`
}

export function formatDeg(deg: number | null, digits = 2): string {
  return deg === null || !Number.isFinite(deg) ? DASH : `${deg.toFixed(digits)}°`
}

export function formatLat(lat: number | null): string {
  return lat === null ? DASH : `${Math.abs(lat).toFixed(2)}° ${lat >= 0 ? 'N' : 'S'}`
}

export function formatLon(lon: number | null): string {
  return lon === null ? DASH : `${Math.abs(lon).toFixed(2)}° ${lon >= 0 ? 'E' : 'W'}`
}

export interface StatRow {
  label: string
  value: string
  /** Optional hover explanation. */
  hint?: string
}

/** Osculating-element rows for the stats table. */
export function elementRows(s: TargetStats): StatRow[] {
  const e = s.elements
  if (!e) return []
  const alt = (r: number): string => formatKm(r - EARTH_RADIUS_KM)
  return [
    {
      label: 'Periapsis',
      value: alt(e.periapsisRadiusKm),
      hint: `Altitude above the equatorial radius (radius ${formatKm(e.periapsisRadiusKm)})`,
    },
    {
      label: 'Apoapsis',
      value: Number.isFinite(e.apoapsisRadiusKm) ? alt(e.apoapsisRadiusKm) : 'unbound',
      hint: `Altitude above the equatorial radius (radius ${formatKm(e.apoapsisRadiusKm)})`,
    },
    { label: 'Eccentricity', value: e.eccentricity.toFixed(5) },
    { label: 'Inclination', value: formatDeg(e.inclinationDeg) },
    { label: 'RAAN', value: formatDeg(e.raanDeg), hint: 'Right ascension of the ascending node' },
    { label: 'Arg. of periapsis', value: formatDeg(e.argPeriapsisDeg) },
    { label: 'True anomaly', value: formatDeg(e.trueAnomalyDeg) },
    { label: 'Semi-major axis', value: formatKm(e.semiMajorAxisKm) },
    {
      label: 'Period',
      value: e.periodS === null ? 'unbound' : formatDuration(e.periodS * 1000),
    },
  ]
}

export { DASH }
