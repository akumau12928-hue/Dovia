const DEFAULT_POLL_INTERVAL_MS = 1100
const MAX_POLL_RETRY_DELAY_MS = 8000

export function isActiveJob(job) {
  return ['queued', 'running'].includes(job?.status)
}

export function isPollingRetryableError(error) {
  if (error?.status === undefined || error?.status === null) return true

  const status = Number(error.status)
  if (!Number.isInteger(status)) return true

  return status === 408 || status === 429 || status >= 500
}

export function getPollingRetryDelay(failures = 0) {
  const attempt = Math.max(0, Math.floor(Number(failures) || 0))
  const exponent = Math.min(attempt, 3)
  return Math.min(MAX_POLL_RETRY_DELAY_MS, DEFAULT_POLL_INTERVAL_MS * (2 ** exponent))
}
