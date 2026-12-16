import test from 'node:test'
import assert from 'node:assert/strict'
import { getPollingRetryDelay, isActiveJob, isPollingRetryableError } from '../public/polling.js'

test('polling retries temporary network and server errors', () => {
  assert.equal(isPollingRetryableError(new TypeError('fetch failed')), true)
  assert.equal(isPollingRetryableError({ status: 408 }), true)
  assert.equal(isPollingRetryableError({ status: 429 }), true)
  assert.equal(isPollingRetryableError({ status: 503 }), true)
})

test('polling does not retry permanent client errors', () => {
  assert.equal(isPollingRetryableError({ status: 400 }), false)
  assert.equal(isPollingRetryableError({ status: 401 }), false)
  assert.equal(isPollingRetryableError({ status: 404 }), false)
})

test('polling retry delay increases gradually and is capped', () => {
  assert.equal(getPollingRetryDelay(0), 1100)
  assert.equal(getPollingRetryDelay(1), 2200)
  assert.equal(getPollingRetryDelay(2), 4400)
  assert.equal(getPollingRetryDelay(3), 8000)
  assert.equal(getPollingRetryDelay(8), 8000)
})

test('only queued and running jobs continue polling', () => {
  assert.equal(isActiveJob({ status: 'queued' }), true)
  assert.equal(isActiveJob({ status: 'running' }), true)
  assert.equal(isActiveJob({ status: 'completed' }), false)
  assert.equal(isActiveJob({ status: 'failed' }), false)
  assert.equal(isActiveJob(null), false)
})
