/** Human-readable message for a caught value (`catch (e)` gives `unknown`). */
export function describeError(e: unknown): string {
  if (e instanceof Error) return e.message
  return typeof e === 'string' ? e : String(e)
}
