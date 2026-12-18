import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { doviaDl, getAudioChoices, downloadAudioMedia, validateAudioFile } from '../aio.js'

test('audio option is limited to YouTube and TikTok URLs', () => {
  const makeResult = (source, originalUrl) => ({ ok: true, source, originalUrl })
  assert.equal(getAudioChoices(makeResult('youtube', 'https://www.youtube.com/watch?v=abcdefghijk'))[0].quality, 'MP3 192 kbps')
  assert.equal(getAudioChoices(makeResult('tiktok', 'https://www.tiktok.com/@demo/video/123456789')).length, 1)
  assert.deepEqual(getAudioChoices(makeResult('instagram', 'https://www.instagram.com/reel/abc123/')), [])
  assert.deepEqual(getAudioChoices(makeResult('youtube', 'https://www.instagram.com/reel/abc123/')), [])
})

test('audio engine rejects unsupported platforms before starting yt-dlp', async () => {
  await assert.rejects(
    downloadAudioMedia(
      { ok: true, source: 'instagram', originalUrl: 'https://www.instagram.com/reel/abc123/' },
      { mediaType: 'audio', extension: 'mp3' },
    ),
    { code: 'AUDIO_PLATFORM_UNSUPPORTED' },
  )
})

test('FFprobe accepts a generated MP3 and rejects another audio codec', async (t) => {
  const ffmpegCheck = spawnSync('ffmpeg', ['-version'], { encoding: 'utf8' })
  const ffprobeCheck = spawnSync('ffprobe', ['-version'], { encoding: 'utf8' })
  if (ffmpegCheck.error || ffmpegCheck.status !== 0 || ffprobeCheck.error || ffprobeCheck.status !== 0) {
    t.skip('FFmpeg and FFprobe are required for this validation test')
    return
  }

  const directory = await mkdtemp(join(tmpdir(), 'dovia-audio-validation-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const mp3Path = join(directory, 'sample.mp3')
  const m4aPath = join(directory, 'sample.m4a')

  const mp3 = spawnSync('ffmpeg', [
    '-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'sine=frequency=880:duration=1',
    '-c:a', 'libmp3lame', '-b:a', '192k', mp3Path,
  ], { encoding: 'utf8' })
  if (mp3.error || mp3.status !== 0) {
    t.skip('This FFmpeg build cannot generate an MP3 test fixture')
    return
  }

  const verified = await validateAudioFile(mp3Path)
  assert.equal(verified.verified, true)
  assert.equal(verified.audioCodec, 'mp3')
  assert.ok(verified.audioStreams > 0)

  const m4a = spawnSync('ffmpeg', [
    '-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=1',
    '-c:a', 'aac', '-b:a', '128k', m4aPath,
  ], { encoding: 'utf8' })
  if (m4a.error || m4a.status !== 0) {
    t.skip('This FFmpeg build cannot generate an AAC test fixture')
    return
  }
  await assert.rejects(validateAudioFile(m4aPath), { code: 'OUTPUT_INVALID_AUDIO_FORMAT' })
})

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
