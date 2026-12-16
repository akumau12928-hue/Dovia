import test from 'node:test'
import assert from 'node:assert/strict'
import { doviaDl } from '../aio.js'

function hangingFetch(_url, { signal } = {}) {
  return new Promise((_resolve, reject) => {
    // Keep a referenced timer alive because AbortSignal.timeout uses an unref'ed timer.
    const guard = setTimeout(() => reject(new Error('Mock request guard timer elapsed')), 10_000)
    const rejectOnAbort = () => {
      clearTimeout(guard)
      reject(signal.reason || new DOMException('Aborted', 'AbortError'))
    }
    if (signal?.aborted) return rejectOnAbort()
    signal?.addEventListener('abort', rejectOnAbort, { once: true })
  })
}

test('short-link expansion respects the configured request timeout', async () => {
  const originalFetch = globalThis.fetch
  globalThis.fetch = hangingFetch
  try {
    const result = await doviaDl('https://vt.tiktok.com/ZSexample/', {
      requestTimeoutMs: 1_000,
      retries: 0,
    })
    assert.equal(result.ok, false)
    assert.equal(result.code, 'REQUEST_TIMEOUT')
    assert.equal(result.retryable, true)
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('short-link expansion stops promptly when the caller aborts', async () => {
  const originalFetch = globalThis.fetch
  const controller = new AbortController()
  globalThis.fetch = hangingFetch
  const abortTimer = setTimeout(() => controller.abort(), 15)
  try {
    const result = await doviaDl('https://vt.tiktok.com/ZSexample/', {
      requestTimeoutMs: 5_000,
      retries: 0,
      signal: controller.signal,
    })
    assert.equal(result.ok, false)
    assert.equal(result.code, 'ABORTED')
  } finally {
    clearTimeout(abortTimer)
    globalThis.fetch = originalFetch
  }
})


test('an already-aborted inspection does not start a platform fallback', async () => {
  const controller = new AbortController()
  controller.abort()

  const result = await doviaDl('https://www.youtube.com/watch?v=abcdefghijk', {
    signal: controller.signal,
    retries: 0,
  })

  assert.equal(result.ok, false)
  assert.equal(result.code, 'ABORTED')
})

function createTikTokProbeMock() {
  let probeStartedResolve
  const probeStarted = new Promise((resolve) => { probeStartedResolve = resolve })
  const item = {
    desc: 'Demo TikTok video',
    author: { uniqueId: 'demo' },
    video: {
      bitrateInfo: [{ PlayAddr: { Url: 'https://media.example.test/video.mp4' }, gear_name: 'playback' }],
      playAddr: 'https://media.example.test/video.mp4',
      cover: '',
      duration: 3,
    },
  }
  const html = `<script id="api-data">${JSON.stringify({ videoDetail: { itemInfo: { itemStruct: item } } })}</script>`

  return {
    probeStarted,
    fetch: (input, options = {}) => {
      const url = new URL(input)
      if (url.hostname === 'www.tiktok.com') {
        return Promise.resolve({
          url: url.toString(),
          ok: true,
          status: 200,
          headers: { getSetCookie: () => [], get: () => null },
          body: { cancel: async () => {} },
          text: async () => html,
        })
      }
      if (url.hostname === 'media.example.test') {
        probeStartedResolve()
        return hangingFetch(input, options)
      }
      throw new Error(`Unexpected mock URL: ${url.hostname}`)
    },
  }
}

test('media verification respects the configured request timeout', async () => {
  const originalFetch = globalThis.fetch
  const mock = createTikTokProbeMock()
  globalThis.fetch = mock.fetch
  try {
    const result = await doviaDl('https://www.tiktok.com/@demo/video/123456789', {
      requestTimeoutMs: 1_000,
      retries: 0,
    })
    assert.equal(result.ok, false)
    assert.equal(result.code, 'REQUEST_TIMEOUT')
    assert.equal(result.retryable, true)
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('media verification stops when the inspection is cancelled', async () => {
  const originalFetch = globalThis.fetch
  const controller = new AbortController()
  const mock = createTikTokProbeMock()
  globalThis.fetch = mock.fetch
  try {
    const inspection = doviaDl('https://www.tiktok.com/@demo/video/123456789', {
      requestTimeoutMs: 5_000,
      retries: 0,
      signal: controller.signal,
    })
    await mock.probeStarted
    controller.abort()
    const result = await inspection
    assert.equal(result.ok, false)
    assert.equal(result.code, 'ABORTED')
  } finally {
    globalThis.fetch = originalFetch
  }
})
