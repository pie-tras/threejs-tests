/** "YYYY-MM-DD HH:MM:SS UTC" */
export function formatUtc(ms: number): string {
  return `${new Date(ms).toISOString().slice(0, 19).replace('T', ' ')} UTC`
}

/** Human-sized duration: "42 s", "3 min 5 s", "2 h 10 min", "4.2 d", "2.36 y". */
export function formatDuration(ms: number): string {
  const s = Math.round(ms / 1000)
  if (s < 60) return `${s} s`
  if (s < 3600) return `${Math.floor(s / 60)} min ${s % 60} s`
  if (s < 86_400) return `${Math.floor(s / 3600)} h ${Math.floor((s % 3600) / 60)} min`
  const d = s / 86_400
  return d < 365 ? `${d.toFixed(1)} d` : `${(d / 365.25).toFixed(2)} y`
}
