export function getErrorMessage(error: unknown, fallback?: string): string {
  if (fallback === undefined && error instanceof Error) return error.message
  if (typeof error === 'object' && error !== null && 'message' in error) {
    const message = error.message
    if (typeof message === 'string') return message
  }
  return fallback ?? String(error)
}
