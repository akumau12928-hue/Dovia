import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readFile, rm, utimes, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createApp, validateSupportedVideoUrl } from '../server.js'

const ACCESS_KEY = 'test-secret-access-key-with-32-chars'

test('URL validator accepts the supported public video platforms', () => {
  assert.equal(validateSupportedVideoUrl('https://www.youtube.com/watch?v=abc123').platform, 'youtube')
  assert.equal(validateSupportedVideoUrl('https://vm.tiktok.com/ZSabc123/').platform, 'tiktok')
  assert.equal(validateSupportedVideoUrl('https://www.instagram.com/reel/abc123/').platform, 'instagram')
})

test('URL validator rejects arbitrary hosts, local addresses, and non-video pages', () => {
  assert.throws(() => validateSupportedVideoUrl('http://127.0.0.1/secret'), { code: 'UNSUPPORTED_HOST' })
  assert.throws(() => validateSupportedVideoUrl('https://example.com/video.mp4'), { code: 'UNSUPPORTED_PLATFORM' })
  assert.throws(() => validateSupportedVideoUrl('https://www.instagram.com/accounts/login/'), { code: 'INVALID_VIDEO_URL' })
  assert.throws(() => validateSupportedVideoUrl('file:///C:/temp/video.mp4'), { code: 'INVALID_URL' })
})

test('API inspects, queues, reports progress, and serves a validated MP4 file', async (t) => {
  const tempRoot = await mkdtemp(join(tmpdir(), 'dovia-api-test-'))
  const downloadDir = join(tempRoot, 'downloads')
  let generatedDownloadPath = ''
  const app = createApp({
    accessKey: ACCESS_KEY,
    downloadDir,
    scraper: async (url, options) => {
      assert.ok(options.signal instanceof AbortSignal, 'inspection should receive an AbortSignal')
      return {
        ok: true,
        source: 'youtube',
        title: 'Demo video',
        author: 'Demo author',
        thumbnail: 'https://i.ytimg.com/vi/abc123/hqdefault.jpg',
        duration: 60,
        originalUrl: url,
        medias: [{ index: 0, quality: '720p', extension: 'mp4', directUrl: 'https://media.invalid/private', videoAvailable: true, audioAvailable: true, height: 720, vcodec: 'avc1' }],
      }
    },
    choicesBuilder: (result) => result.medias,
    downloader: async (_result, _media, options) => {
      await mkdir(options.outputDir, { recursive: true })
      const path = join(options.outputDir, 'demo-video.mp4')
      generatedDownloadPath = path
      await writeFile(path, Buffer.from('test-mp4-content'))
      options.onProgress({ percent: 45, stage: 'download', speed: '1MiB/s', eta: '2s' })
      return { ok: true, path, fileName: '../demo-video.mp4', formattedSize: '16 B', audioVideoVerified: true }
    },
    maxConcurrentDownloads: 1,
    maxQueueSize: 2,
  })
  const server = app.listen(0, '127.0.0.1')
  await new Promise((resolve) => server.once('listening', resolve))
  const baseUrl = `http://127.0.0.1:${server.address().port}`
  const headers = { 'content-type': 'application/json', 'x-dovia-key': ACCESS_KEY }

  t.after(async () => {
    app.locals.close()
    await new Promise((resolve) => server.close(resolve))
    await rm(tempRoot, { recursive: true, force: true })
  })

  const homeResponse = await fetch(`${baseUrl}/`)
  assert.equal(homeResponse.status, 200)
  const homeHtml = await homeResponse.text()
  assert.match(homeHtml, /Dovia/)
  assert.doesNotMatch(homeHtml, /Simpan MP4/)
  assert.match(homeHtml, /<dialog class=\"download-dialog\" id=\"downloadDialog\"/)
  assert.doesNotMatch(homeHtml, /formatCount|Pilih kualitas video.*format/i)
  const cssResponse = await fetch(`${baseUrl}/styles.css`)
  assert.equal(cssResponse.status, 200)
  const styles = await cssResponse.text()
  assert.match(styles, /@media \(max-width: 700px\)/)
  assert.match(styles, /\.quality-action\.audio\s*\{\s*grid-column:\s*1\s*\/\s*-1/)
  const appScriptResponse = await fetch(`${baseUrl}/app.js`)
  assert.equal(appScriptResponse.status, 200)
  const appScript = await appScriptResponse.text()
  assert.match(appScript, /Download HD/)
  assert.match(appScript, /Download Audio/)
  assert.match(appScript, /state\.inspection\?\.audioAvailable/)
  assert.match(appScript, /\['youtube', 'tiktok'\]/)
  assert.match(appScript, /navigator\.clipboard\.readText\(\)/)
  assert.match(appScript, /updatePasteButton/)
  assert.match(appScript, /Hapus tautan/)
  assert.match(appScript, /startAutomaticDownload/)
  assert.match(appScript, /window\.location\.assign/)
  assert.match(appScript, /scheduleJobPoll/)
  assert.match(appScript, /isPollingRetryableError/)
  assert.doesNotMatch(appScript, /quality-action-resolution|quality-action-detail/)

  const pollingScriptResponse = await fetch(`${baseUrl}/polling.js`)
  assert.equal(pollingScriptResponse.status, 200)
  assert.match(await pollingScriptResponse.text(), /getPollingRetryDelay/)

  const health = await fetch(`${baseUrl}/api/health`).then((response) => response.json())
  assert.equal(health.ok, true)
  assert.equal(health.requiresAccessKey, true)

  const denied = await fetch(`${baseUrl}/api/inspect`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ url: 'https://www.youtube.com/watch?v=abc123' }),
  })
  assert.equal(denied.status, 401)

  const inspectResponse = await fetch(`${baseUrl}/api/inspect`, {
    method: 'POST', headers,
    body: JSON.stringify({ url: 'https://www.youtube.com/watch?v=abc123' }),
  })
  assert.equal(inspectResponse.status, 200)
  const inspected = await inspectResponse.json()
  assert.equal(inspected.platform, 'youtube')
  assert.equal(inspected.formats[0].quality, '720p')
  assert.equal(JSON.stringify(inspected).includes('media.invalid'), false)

  const downloadResponse = await fetch(`${baseUrl}/api/download`, {
    method: 'POST', headers,
    body: JSON.stringify({ inspectId: inspected.inspectId, formatIndex: 1 }),
  })
  assert.equal(downloadResponse.status, 202)
  const createdJob = await downloadResponse.json()

  let job
  for (let attempt = 0; attempt < 20; attempt += 1) {
    const response = await fetch(`${baseUrl}/api/jobs/${createdJob.id}`, { headers })
    job = await response.json()
    if (job.status === 'completed' || job.status === 'failed') break
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  assert.equal(job.status, 'completed')
  assert.equal(job.audioVideoVerified, true)

  const tokenResponse = await fetch(`${baseUrl}/api/jobs/${createdJob.id}/file-token`, { method: 'POST', headers })
  assert.equal(tokenResponse.status, 200)
  const tokenPayload = await tokenResponse.json()
  assert.match(tokenPayload.url, /^\/download\//)
  assert.doesNotMatch(tokenPayload.url, /api\/file/)
  const fileResponse = await fetch(`${baseUrl}${tokenPayload.url}`)
  assert.equal(fileResponse.status, 200)
  assert.equal(fileResponse.headers.get('content-type'), 'video/mp4')
  assert.match(fileResponse.headers.get('content-disposition') || '', /attachment; filename=\"demo-video\.mp4\"/)
  assert.equal(fileResponse.headers.get('content-length'), String(Buffer.byteLength('test-mp4-content')))
  assert.equal(Buffer.from(await fileResponse.arrayBuffer()).toString(), 'test-mp4-content')
  let deliveredJob
  for (let attempt = 0; attempt < 30; attempt += 1) {
    deliveredJob = await fetch(`${baseUrl}/api/jobs/${createdJob.id}`, { headers }).then((response) => response.json())
    if (deliveredJob.downloadServed) break
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  assert.equal(deliveredJob.downloadServed, true, 'the server should mark the completed response as served')
  for (let attempt = 0; attempt < 30 && existsSync(generatedDownloadPath); attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  assert.equal(existsSync(generatedDownloadPath), false, 'temporary MP4 should be removed after a complete response')
  const reusedToken = await fetch(`${baseUrl}${tokenPayload.url}`)
  assert.equal(reusedToken.status, 404)
})

test('API downloads and serves a validated MP3 for YouTube audio mode', async (t) => {
  const tempRoot = await mkdtemp(join(tmpdir(), 'dovia-audio-api-test-'))
  const downloadDir = join(tempRoot, 'downloads')
  let generatedAudioPath = ''
  const app = createApp({
    accessKey: ACCESS_KEY,
    downloadDir,
    scraper: async (url) => ({
      ok: true,
      source: 'youtube',
      title: 'Demo audio',
      originalUrl: url,
      medias: [{ index: 0, quality: '720p', extension: 'mp4', directUrl: 'https://media.invalid/private', videoAvailable: true, audioAvailable: true }],
    }),
    choicesBuilder: (result) => result.medias,
    downloader: async () => assert.fail('Audio request must not call the video downloader'),
    audioDownloader: async (_result, media, options) => {
      assert.equal(media.extension, 'mp3')
      assert.equal(media.quality, 'MP3 192 kbps')
      await mkdir(options.outputDir, { recursive: true })
      const path = join(options.outputDir, 'demo-audio.mp3')
      generatedAudioPath = path
      await writeFile(path, Buffer.from('test-mp3-content'))
      options.onProgress({ percent: 75, stage: 'download', speed: '1MiB/s', eta: '1s' })
      return { ok: true, path, fileName: 'demo-audio.mp3', formattedSize: '16 B', audioVerified: true }
    },
    maxConcurrentDownloads: 1,
  })
  const server = app.listen(0, '127.0.0.1')
  await new Promise((resolve) => server.once('listening', resolve))
  const baseUrl = `http://127.0.0.1:${server.address().port}`
  const headers = { 'content-type': 'application/json', 'x-dovia-key': ACCESS_KEY }

  t.after(async () => {
    app.locals.close()
    await new Promise((resolve) => server.close(resolve))
    await rm(tempRoot, { recursive: true, force: true })
  })

  const inspectedResponse = await fetch(`${baseUrl}/api/inspect`, {
    method: 'POST', headers,
    body: JSON.stringify({ url: 'https://www.youtube.com/watch?v=abcdefghijk' }),
  })
  assert.equal(inspectedResponse.status, 200)
  const inspected = await inspectedResponse.json()
  assert.equal(inspected.audioAvailable, true)

  const createdResponse = await fetch(`${baseUrl}/api/download`, {
    method: 'POST', headers,
    body: JSON.stringify({ inspectId: inspected.inspectId, mediaType: 'audio' }),
  })
  assert.equal(createdResponse.status, 202)
  const createdJob = await createdResponse.json()
  assert.equal(createdJob.mediaType, 'audio')

  let job
  for (let attempt = 0; attempt < 30; attempt += 1) {
    job = await fetch(`${baseUrl}/api/jobs/${createdJob.id}`, { headers }).then((response) => response.json())
    if (job.status === 'completed' || job.status === 'failed') break
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  assert.equal(job.status, 'completed')
  assert.equal(job.audioVerified, true)

  const token = await fetch(`${baseUrl}/api/jobs/${createdJob.id}/file-token`, { method: 'POST', headers }).then((response) => response.json())
  const fileResponse = await fetch(`${baseUrl}${token.url}`)
  assert.equal(fileResponse.status, 200)
  assert.equal(fileResponse.headers.get('content-type'), 'audio/mpeg')
  assert.match(fileResponse.headers.get('content-disposition') || '', /attachment; filename="demo-audio\.mp3"/)
  assert.equal(Buffer.from(await fileResponse.arrayBuffer()).toString(), 'test-mp3-content')

  for (let attempt = 0; attempt < 30 && existsSync(generatedAudioPath); attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  assert.equal(existsSync(generatedAudioPath), false, 'temporary MP3 should be removed after delivery')
})

test('Instagram inspection hides audio and the API rejects forged audio requests', async (t) => {
  const app = createApp({
    accessKey: ACCESS_KEY,
    scraper: async (url) => ({
      ok: true,
      source: 'instagram',
      title: 'Instagram video',
      originalUrl: url,
      medias: [{ index: 0, quality: '720p', extension: 'mp4', directUrl: 'https://media.invalid/instagram', videoAvailable: true, audioAvailable: true }],
    }),
    choicesBuilder: (result) => result.medias,
    // Even a misconfigured choice builder cannot authorize Instagram audio.
    audioChoicesBuilder: () => [{ mediaType: 'audio', quality: 'MP3 192 kbps', extension: 'mp3' }],
  })
  const server = app.listen(0, '127.0.0.1')
  await new Promise((resolve) => server.once('listening', resolve))
  const baseUrl = `http://127.0.0.1:${server.address().port}`
  const headers = { 'content-type': 'application/json', 'x-dovia-key': ACCESS_KEY }

  t.after(async () => {
    app.locals.close()
    await new Promise((resolve) => server.close(resolve))
  })

  const inspectedResponse = await fetch(`${baseUrl}/api/inspect`, {
    method: 'POST', headers,
    body: JSON.stringify({ url: 'https://www.instagram.com/reel/abc123/' }),
  })
  assert.equal(inspectedResponse.status, 200)
  const inspected = await inspectedResponse.json()
  assert.equal(inspected.audioAvailable, false)

  const forgedAudioRequest = await fetch(`${baseUrl}/api/download`, {
    method: 'POST', headers,
    body: JSON.stringify({ inspectId: inspected.inspectId, mediaType: 'audio' }),
  })
  assert.equal(forgedAudioRequest.status, 400)
  assert.equal((await forgedAudioRequest.json()).error.code, 'AUDIO_UNAVAILABLE')
})


test('API cancels an inspection when the client disconnects', async (t) => {
  let startedResolve
  let abortedResolve
  const started = new Promise((resolve) => { startedResolve = resolve })
  const aborted = new Promise((resolve) => { abortedResolve = resolve })

  const app = createApp({
    accessKey: ACCESS_KEY,
    scraper: async (_url, { signal }) => {
      startedResolve()
      await new Promise((resolve) => {
        const onAbort = () => {
          abortedResolve()
          resolve()
        }
        if (signal.aborted) onAbort()
        else signal.addEventListener('abort', onAbort, { once: true })
      })
      return { ok: false, code: 'ABORTED', why: 'Inspection cancelled.' }
    },
  })
  const server = app.listen(0, '127.0.0.1')
  await new Promise((resolve) => server.once('listening', resolve))
  const baseUrl = `http://127.0.0.1:${server.address().port}`
  const controller = new AbortController()

  t.after(async () => {
    app.locals.close()
    await new Promise((resolve) => server.close(resolve))
  })

  const request = fetch(`${baseUrl}/api/inspect`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-dovia-key': ACCESS_KEY },
    body: JSON.stringify({ url: 'https://www.youtube.com/watch?v=abc123' }),
    signal: controller.signal,
  })

  await started
  controller.abort()
  await assert.rejects(request)
  await aborted
})


test('API startup removes only stale Dovia temporary files', async (t) => {
  const tempRoot = await mkdtemp(join(tmpdir(), 'dovia-startup-cleanup-test-'))
  const downloadDir = join(tempRoot, 'downloads')
  await mkdir(downloadDir, { recursive: true })

  const stalePath = join(downloadDir, '.stale.part-123e4567-e89b-42d3-a456-426614174000.mp4.part')
  const completedPath = join(downloadDir, 'completed-video.mp4')
  const freshPath = join(downloadDir, '.fresh.part-123e4567-e89b-42d3-a456-426614174000.mp4')
  await Promise.all([
    writeFile(stalePath, 'stale partial'),
    writeFile(completedPath, 'completed download'),
    writeFile(freshPath, 'fresh partial'),
  ])
  const oldTime = new Date(Date.now() - 5_000)
  await utimes(stalePath, oldTime, oldTime)

  const app = createApp({ downloadDir, tempFileTtlMs: 1_000 })
  t.after(async () => {
    app.locals.close()
    await rm(tempRoot, { recursive: true, force: true })
  })

  await app.locals.ready
  await assert.rejects(readFile(stalePath), { code: 'ENOENT' })
  assert.equal(await readFile(completedPath, 'utf8'), 'completed download')
  assert.equal(await readFile(freshPath, 'utf8'), 'fresh partial')
})

async function createDownloadScenario(t, { downloader, maxConcurrentDownloads = 1, maxQueueSize = 2 } = {}) {
  const tempRoot = await mkdtemp(join(tmpdir(), 'dovia-failure-scenario-'))
  const downloadDir = join(tempRoot, 'downloads')
  const app = createApp({
    accessKey: ACCESS_KEY,
    downloadDir,
    scraper: async (url) => ({
      ok: true,
      source: 'youtube',
      title: 'Scenario video',
      originalUrl: url,
      medias: [{ index: 0, quality: '720p', extension: 'mp4', directUrl: 'https://media.invalid/video', videoAvailable: true, audioAvailable: true }],
    }),
    choicesBuilder: (result) => result.medias,
    downloader,
    maxConcurrentDownloads,
    maxQueueSize,
  })
  const server = app.listen(0, '127.0.0.1')
  await new Promise((resolve) => server.once('listening', resolve))
  const baseUrl = `http://127.0.0.1:${server.address().port}`
  const headers = { 'content-type': 'application/json', 'x-dovia-key': ACCESS_KEY }

  t.after(async () => {
    app.locals.close()
    await new Promise((resolve) => server.close(resolve))
    await rm(tempRoot, { recursive: true, force: true })
  })

  const inspectResponse = await fetch(`${baseUrl}/api/inspect`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ url: 'https://www.youtube.com/watch?v=scenario123' }),
  })
  assert.equal(inspectResponse.status, 200)
  const inspection = await inspectResponse.json()

  async function createJob() {
    const response = await fetch(`${baseUrl}/api/download`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ inspectId: inspection.inspectId, formatIndex: 1 }),
    })
    return { response, payload: await response.json() }
  }

  async function getJob(jobId) {
    const response = await fetch(`${baseUrl}/api/jobs/${jobId}`, { headers })
    return { response, payload: await response.json() }
  }

  return { app, baseUrl, headers, downloadDir, createJob, getJob }
}

async function waitForJobStatus(getJob, jobId, expectedStatus, attempts = 100) {
  let latest
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    latest = await getJob(jobId)
    if (latest.payload.status === expectedStatus) return latest.payload
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  assert.equal(latest?.payload?.status, expectedStatus, `job did not reach ${expectedStatus}`)
  return latest.payload
}

test('queue-full response and queued cancellation do not start the cancelled job', async (t) => {
  let downloaderCalls = 0
  let markFirstStarted
  const firstStarted = new Promise((resolve) => { markFirstStarted = resolve })
  let releaseFirst
  const firstGate = new Promise((resolve) => { releaseFirst = resolve })

  const scenario = await createDownloadScenario(t, {
    maxConcurrentDownloads: 1,
    maxQueueSize: 1,
    downloader: async (_result, _media, options) => {
      downloaderCalls += 1
      markFirstStarted()
      await firstGate
      await mkdir(options.outputDir, { recursive: true })
      const path = join(options.outputDir, 'first-job.mp4')
      await writeFile(path, 'first')
      return { ok: true, path, fileName: 'first-job.mp4', formattedSize: '5 B', audioVideoVerified: true }
    },
  })

  const first = await scenario.createJob()
  assert.equal(first.response.status, 202)
  await firstStarted

  const queued = await scenario.createJob()
  assert.equal(queued.response.status, 202)
  assert.equal(queued.payload.status, 'queued')

  const overflow = await scenario.createJob()
  assert.equal(overflow.response.status, 429)
  assert.equal(overflow.payload.error.code, 'QUEUE_FULL')

  const cancelled = await fetch(`${scenario.baseUrl}/api/jobs/${queued.payload.id}`, {
    method: 'DELETE',
    headers: scenario.headers,
  })
  assert.equal(cancelled.status, 200)
  assert.equal((await cancelled.json()).status, 'cancelled')

  releaseFirst()
  await waitForJobStatus(scenario.getJob, first.payload.id, 'completed')
  assert.equal(downloaderCalls, 1, 'cancelled queued job must never reach the downloader')
})

test('cancelling a running job aborts the downloader and marks the job cancelled', async (t) => {
  let markStarted
  const started = new Promise((resolve) => { markStarted = resolve })
  let markAborted
  const aborted = new Promise((resolve) => { markAborted = resolve })

  const scenario = await createDownloadScenario(t, {
    downloader: async (_result, _media, { signal }) => {
      markStarted()
      await new Promise((_resolve, reject) => {
        const abort = () => {
          markAborted()
          const error = new Error('Download aborted by test')
          error.code = 'ABORTED'
          reject(error)
        }
        if (signal.aborted) abort()
        else signal.addEventListener('abort', abort, { once: true })
      })
    },
  })

  const created = await scenario.createJob()
  assert.equal(created.response.status, 202)
  await started

  const cancelResponse = await fetch(`${scenario.baseUrl}/api/jobs/${created.payload.id}`, {
    method: 'DELETE',
    headers: scenario.headers,
  })
  assert.equal(cancelResponse.status, 200)
  await aborted

  const finalJob = await waitForJobStatus(scenario.getJob, created.payload.id, 'cancelled')
  assert.equal(finalJob.error.code, 'ABORTED')
})

test('unverified download output is rejected and its generated file is removed', async (t) => {
  let generatedPath = ''
  const scenario = await createDownloadScenario(t, {
    downloader: async (_result, _media, options) => {
      await mkdir(options.outputDir, { recursive: true })
      generatedPath = join(options.outputDir, 'unverified.mp4')
      await writeFile(generatedPath, 'not verified')
      return { ok: true, path: generatedPath, fileName: 'unverified.mp4', audioVideoVerified: false }
    },
  })

  const created = await scenario.createJob()
  assert.equal(created.response.status, 202)
  const finalJob = await waitForJobStatus(scenario.getJob, created.payload.id, 'failed')
  assert.equal(finalJob.error.code, 'OUTPUT_VALIDATION_FAILED')
  await assert.rejects(readFile(generatedPath), { code: 'ENOENT' })
})

test('a failed download releases its slot so the next queued job can run', async (t) => {
  let downloaderCalls = 0
  let markFirstStarted
  const firstStarted = new Promise((resolve) => { markFirstStarted = resolve })
  let releaseFirstFailure
  const firstFailureGate = new Promise((resolve) => { releaseFirstFailure = resolve })
  let markSecondStarted
  const secondStarted = new Promise((resolve) => { markSecondStarted = resolve })

  const scenario = await createDownloadScenario(t, {
    maxConcurrentDownloads: 1,
    maxQueueSize: 1,
    downloader: async (_result, _media, options) => {
      downloaderCalls += 1
      if (downloaderCalls === 1) {
        markFirstStarted()
        await firstFailureGate
        throw new Error('Simulated downloader failure')
      }
      markSecondStarted()
      await mkdir(options.outputDir, { recursive: true })
      const path = join(options.outputDir, 'second-job.mp4')
      await writeFile(path, 'second')
      return { ok: true, path, fileName: 'second-job.mp4', formattedSize: '6 B', audioVideoVerified: true }
    },
  })

  const first = await scenario.createJob()
  assert.equal(first.response.status, 202)
  await firstStarted
  const second = await scenario.createJob()
  assert.equal(second.response.status, 202)
  assert.equal(second.payload.status, 'queued')

  releaseFirstFailure()
  const failedJob = await waitForJobStatus(scenario.getJob, first.payload.id, 'failed')
  assert.equal(failedJob.error.message, 'Simulated downloader failure')
  await secondStarted
  await waitForJobStatus(scenario.getJob, second.payload.id, 'completed')
  assert.equal(downloaderCalls, 2)
})
