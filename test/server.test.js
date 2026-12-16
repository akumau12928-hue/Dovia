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
  assert.match(await cssResponse.text(), /@media \(max-width: 700px\)/)
  const appScriptResponse = await fetch(`${baseUrl}/app.js`)
  assert.equal(appScriptResponse.status, 200)
  const appScript = await appScriptResponse.text()
  assert.match(appScript, /Download HD/)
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
  const deliveredJob = await fetch(`${baseUrl}/api/jobs/${createdJob.id}`, { headers }).then((response) => response.json())
  assert.equal(deliveredJob.downloadServed, true)
  for (let attempt = 0; attempt < 30 && existsSync(generatedDownloadPath); attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  assert.equal(existsSync(generatedDownloadPath), false, 'temporary MP4 should be removed after a complete response')
  const reusedToken = await fetch(`${baseUrl}${tokenPayload.url}`)
  assert.equal(reusedToken.status, 404)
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
