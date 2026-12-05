import type { EphemerisStatus } from '../../three/orbit/ephemeris-follower'

export function ephemerisStatusText(s: EphemerisStatus): string {
  switch (s.state) {
    case 'idle':
      return ''
    case 'loading':
      return 'Loading ephemeris…'
    case 'ready': {
      const fallback = s.earthFrame !== 'ITRF93' || s.moonFrame !== 'MOON_ME'
      return `DE440 · ${s.earthFrame} · ${s.moonFrame}${fallback ? ' (fallback orientation)' : ''}`
    }
    case 'error':
      return `Ephemeris unavailable — is anise-util running? (${s.message})`
  }
}
