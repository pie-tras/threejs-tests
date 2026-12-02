/**
 * Keys name stored items (OEMs, images) on the API and are used as URL path
 * segments: 1–64 of A–Z a–z 0–9 . _ - (mirrors `validate_key` in anise-util).
 */
export function sanitizeKey(name: string, fallback = 'item'): string {
  return (
    name
      .replace(/\.[^.]*$/, '') // drop extension
      .replace(/[^A-Za-z0-9._-]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 64) || fallback
  )
}
