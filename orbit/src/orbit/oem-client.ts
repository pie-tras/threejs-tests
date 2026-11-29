/*
 * Client for the OEM endpoints of the ephemeris API (anise-util in this repo).
 *
 * The API parses OEMs with ANISE, normalises them to EME2000 (the render frame) and
 * interpolates states with the OEM's declared method. Times are UTC Unix ms.
 */

export interface OemSummary {
  key: string
  objectId: string
  objectName: string | null
  /** CENTER_NAME + REF_FRAME as written in the file. */
  sourceFrame: string
  /** Frame of all returned states. */
  frame: 'EME2000'
  startMs: number
  endMs: number
  stateCount: number
  interpolation: string
  degree: number
}

/** Interpolated states; times are explicit since the last step can be uneven. */
export interface OemStates {
  key: string
  frame: 'EME2000'
  count: number
  timesMs: number[]
  positionKm: number[]
  velocityKmS: number[]
}

export class OemClient {
  constructor(private readonly baseUrl: string) {}

  /** Upload (or replace) an OEM under `key`. */
  upload(key: string, text: string): Promise<OemSummary> {
    return this.request(`/oem/${encodeURIComponent(key)}`, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain' },
      body: text,
    })
  }

  list(): Promise<OemSummary[]> {
    return this.request('/oem')
  }

  async remove(key: string): Promise<void> {
    await this.request(`/oem/${encodeURIComponent(key)}`, { method: 'DELETE' })
  }

  /** States over [startMs, endMs] ∩ coverage, every `stepS` seconds (plus the end). */
  states(key: string, startMs: number, endMs: number, stepS: number, signal?: AbortSignal) {
    const params = new URLSearchParams({
      start: String(startMs),
      end: String(endMs),
      step: String(stepS),
    })
    return this.request<OemStates>(`/oem/${encodeURIComponent(key)}/states?${params}`, { signal })
  }

  private async request<T>(path: string, init?: RequestInit): Promise<T> {
    const res = await fetch(`${this.baseUrl.replace(/\/$/, '')}${path}`, init)
    const body = await res.json().catch(() => null)
    if (!res.ok) {
      const message = body && typeof body.error === 'string' ? body.error : res.statusText
      throw new Error(message)
    }
    return body as T
  }
}

/** Keys are URL path segments; mirror the API's rule. */
export function sanitizeOemKey(name: string): string {
  return (
    name
      .replace(/\.[^.]*$/, '') // drop extension
      .replace(/[^A-Za-z0-9._-]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 64) || 'oem'
  )
}
