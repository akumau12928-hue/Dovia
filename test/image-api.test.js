import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createApp, validateSupportedMediaUrl } from '../server.js'

const ACCESS_KEY = 'test-secret-access-key-with-32-chars'
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
const JPEG_SIGNATURE = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46])

async function waitForJob(baseUrl, headers, jobId) {
  let job
  for (let attempt = 0; attempt < 60; attempt += 1) {
    const response = await fetch(`${baseUrl}/api/jobs/${jobId}`, { headers })
    job = await response.json()
    if (job.status === 'completed' || job.status === 'failed') return job
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  return job
}

test('generic media URL validator accepts image posts and existing video links', () => {
  assert.deepEqual(
    (({ platform, mediaHint }) => ({ platform, mediaHint }))(validateSupportedMediaUrl('https://www.instagram.com/p/abc123/')),
    { platform: 'instagram', mediaHint: 'post' },
  )
  assert.deepEqual(
    (({ platform, mediaHint }) => ({ platform, mediaHint }))(validateSupportedMediaUrl('https://www.tiktok.com/@demo/photo/123456789')),
    { platform: 'tiktok', mediaHint: 'image' },
  )
  assert.equal(validateSupportedMediaUrl('https://www.tiktok.com/t/ZSGQxA9L6/').mediaHint, 'unknown')
  assert.equal(validateSupportedMediaUrl('https://www.youtube.com/watch?v=abc123').mediaHint, 'video')
  assert.throws(() => validateSupportedMediaUrl('http://127.0.0.1/private'), { code: 'UNSUPPORTED_HOST' })
})

test('image API inspects, downloads, validates, and streams individual images and ZIP', async (t) => {
  const tempRoot = await mkdtemp(join(tmpdir(), 'dovia-image-api-test-'))
  const downloadDir = join(tempRoot, 'downloads')
  let archiveCalls = 0
  const app = createApp({
    accessKey: ACCESS_KEY,
    downloadDir,
    imageCleanupDelayMs: 60,
    imageInspector: async (platform, url) => {
      assert.equal(platform, 'instagram')
      assert.match(url, /instagram\.com\/p\//)
      return {
        mediaType: 'image',
        title: 'Demo carousel',
        author: 'demo-user',
        images: [
          {
            extension: 'png', width: 800, height: 1200,
            previewUrl: 'https://scontent.cdninstagram.com/a.png',
            downloadUrl: 'https://scontent.cdninstagram.com/a.png?signature=private-test',
          },
          {
            extension: 'jpg', width: 1000, height: 1500,
            previewUrl: 'https://scontent.cdninstagram.com/b.jpg',
            downloadUrl: 'https://scontent.cdninstagram.com/b.jpg?signature=private-test',
          },
        ],
      }
    },
    imageDownloader: async (_platform, _url, options) => {
      assert.equal(options.expectedImages.length, 2, 'the download worker must receive the URLs captured by Inspect')
      assert.equal(options.expectedImages[0].downloadUrl, 'https://scontent.cdninstagram.com/a.png?signature=private-test')
      await mkdir(options.outputDir, { recursive: true })
      const first = join(options.outputDir, 'first.png')
      const second = join(options.outputDir, 'second.jpg')
      await writeFile(first, Buffer.concat([PNG_SIGNATURE, Buffer.alloc(20, 1)]))
      await writeFile(second, Buffer.concat([JPEG_SIGNATURE, Buffer.alloc(20, 2)]))
      options.onProgress({ percent: 90, stage: 'validate', message: 'Memvalidasi file gambar...' })
      return {
        files: [
          { path: first, fileName: 'first.png' },
          { path: second, fileName: 'second.jpg' },
        ],
      }
    },
    imageArchiveBuilder: async (files, archivePath) => {
      archiveCalls += 1
      assert.equal(files.length, 2)
      assert.deepEqual(files.map((file) => file.fileName), ['demo-user_01.png', 'demo-user_02.jpg'])
      await writeFile(archivePath, Buffer.from([0x50, 0x4b, 0x03, 0x04, 1, 2, 3, 4]))
      return { path: archivePath, fileName: 'demo-user.zip' }
    },
  })

  await app.locals.ready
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
    method: 'POST', headers,
    body: JSON.stringify({ url: 'https://www.instagram.com/p/demo-carousel/' }),
  })
  assert.equal(inspectResponse.status, 200)
  const inspected = await inspectResponse.json()
  assert.equal(inspected.mediaType, 'image')
  assert.equal(inspected.imageCount, 2)
  assert.equal(inspected.images[1].extension, 'jpg')
  assert.equal(JSON.stringify(inspected).includes('downloadUrl'), false, 'signed CDN sources must remain server-side')
  assert.equal(JSON.stringify(inspected).includes('signature=private-test'), false, 'signed CDN queries must not be exposed')
  assert.equal(JSON.stringify(inspected).includes('fbcdn'), false, 'only safe preview URLs are returned')

  const wrongModeResponse = await fetch(`${baseUrl}/api/download`, {
    method: 'POST', headers,
    body: JSON.stringify({ inspectId: inspected.inspectId, mediaType: 'video', formatIndex: 1 }),
  })
  assert.equal(wrongModeResponse.status, 400)
  assert.equal((await wrongModeResponse.json()).error.code, 'VIDEO_UNAVAILABLE')

  const createResponse = await fetch(`${baseUrl}/api/download`, {
    method: 'POST', headers,
    body: JSON.stringify({ inspectId: inspected.inspectId, mediaType: 'image', imageIndex: 0 }),
  })
  assert.equal(createResponse.status, 202)
  const createdJob = await createResponse.json()
  const job = await waitForJob(baseUrl, headers, createdJob.id)
  assert.equal(job.status, 'completed')
  assert.equal(job.mediaType, 'image')
  assert.equal(job.imageFiles.length, 2)
  assert.equal(job.downloadTarget, 'image')
  assert.equal(job.archiveName, undefined)
  assert.equal(job.imageFiles[0].fileName, 'demo-user_01.png')
  assert.equal(job.imageFiles[1].fileName, 'demo-user_02.jpg')
  assert.equal(archiveCalls, 0, 'individual image downloads must not create a ZIP')

  const firstImageTokenResponse = await fetch(`${baseUrl}/api/jobs/${createdJob.id}/file-token`, {
    method: 'POST', headers,
    body: JSON.stringify({ imageIndex: 0 }),
  })
  assert.equal(firstImageTokenResponse.status, 200)
  const firstImageToken = await firstImageTokenResponse.json()
  const firstImageResponse = await fetch(`${baseUrl}${firstImageToken.url}`)
  assert.equal(firstImageResponse.status, 200)
  assert.equal(firstImageResponse.headers.get('content-type'), 'image/png')
  assert.match(firstImageResponse.headers.get('content-disposition') || '', /demo-user_01\.png/)
  assert.deepEqual(Buffer.from(await firstImageResponse.arrayBuffer()).subarray(0, 8), PNG_SIGNATURE)

  const zipTokenResponse = await fetch(`${baseUrl}/api/jobs/${createdJob.id}/file-token`, {
    method: 'POST', headers,
    body: JSON.stringify({ archive: true }),
  })
  assert.equal(zipTokenResponse.status, 200)
  const zipToken = await zipTokenResponse.json()
  assert.equal(archiveCalls, 1, 'ZIP is created only after the user requests it')
  const zipResponse = await fetch(`${baseUrl}${zipToken.url}`)
  assert.equal(zipResponse.status, 200)
  assert.equal(zipResponse.headers.get('content-type'), 'application/zip')
  assert.match(zipResponse.headers.get('content-disposition') || '', /demo-user\.zip/)
  assert.deepEqual(Buffer.from(await zipResponse.arrayBuffer()).subarray(0, 4), Buffer.from([0x50, 0x4b, 0x03, 0x04]))

  const imageJobDirectory = join(downloadDir, `.dovia-images-${createdJob.id}`)
  assert.equal(archiveCalls, 1, 'an existing ZIP is reused')
  await new Promise((resolve) => setTimeout(resolve, 30))
  assert.equal(existsSync(imageJobDirectory), false, 'the complete image job folder is removed after ZIP transfer finishes')
})

test('image API removes the whole temporary folder after every individual image was delivered', async (t) => {
  const tempRoot = await mkdtemp(join(tmpdir(), 'dovia-image-individual-cleanup-test-'))
  const downloadDir = join(tempRoot, 'downloads')
  const app = createApp({
    accessKey: ACCESS_KEY,
    downloadDir,
    imageCleanupDelayMs: 60_000,
    imageInspector: async () => ({
      mediaType: 'image',
      author: 'creator-handle',
      images: [
        { extension: 'png', width: 320, height: 480, previewUrl: 'https://scontent.cdninstagram.com/one.png' },
        { extension: 'jpg', width: 640, height: 960, previewUrl: 'https://scontent.cdninstagram.com/two.jpg' },
      ],
    }),
    imageDownloader: async (_platform, _url, options) => {
      await mkdir(options.outputDir, { recursive: true })
      const first = join(options.outputDir, 'first.png')
      const second = join(options.outputDir, 'second.jpg')
      await writeFile(first, Buffer.concat([PNG_SIGNATURE, Buffer.alloc(20, 1)]))
      await writeFile(second, Buffer.concat([JPEG_SIGNATURE, Buffer.alloc(20, 2)]))
      return { files: [{ path: first }, { path: second }] }
    },
  })

  await app.locals.ready
  const server = app.listen(0, '127.0.0.1')
  await new Promise((resolve) => server.once('listening', resolve))
  const baseUrl = `http://127.0.0.1:${server.address().port}`
  const headers = { 'content-type': 'application/json', 'x-dovia-key': ACCESS_KEY }
  t.after(async () => {
    app.locals.close()
    await new Promise((resolve) => server.close(resolve))
    await rm(tempRoot, { recursive: true, force: true })
  })

  const inspected = await fetch(`${baseUrl}/api/inspect`, {
    method: 'POST', headers,
    body: JSON.stringify({ url: 'https://www.instagram.com/p/individual-cleanup/' }),
  }).then((response) => response.json())
  const created = await fetch(`${baseUrl}/api/download`, {
    method: 'POST', headers,
    body: JSON.stringify({ inspectId: inspected.inspectId, mediaType: 'image', imageIndex: 0 }),
  }).then((response) => response.json())
  const job = await waitForJob(baseUrl, headers, created.id)
  assert.equal(job.status, 'completed')
  assert.deepEqual(job.imageFiles.map((file) => file.fileName), [
    'creator-handle_01.png', 'creator-handle_02.jpg',
  ])

  const imageJobDirectory = join(downloadDir, `.dovia-images-${created.id}`)
  assert.equal(existsSync(imageJobDirectory), true)

  for (const imageIndex of [0, 1]) {
    const token = await fetch(`${baseUrl}/api/jobs/${created.id}/file-token`, {
      method: 'POST', headers,
      body: JSON.stringify({ imageIndex }),
    }).then((response) => response.json())
    const response = await fetch(`${baseUrl}${token.url}`)
    assert.equal(response.status, 200)
    assert.match(response.headers.get('content-disposition') || '', new RegExp(`creator-handle_0${imageIndex + 1}`))
    await response.arrayBuffer()
  }

  await new Promise((resolve) => setTimeout(resolve, 30))
  assert.equal(existsSync(imageJobDirectory), false, 'temporary images and ZIP artifacts are removed once all individual files are sent')
})

test('image API rejects incomplete extractor output rather than silently serving fewer images', async (t) => {
  const tempRoot = await mkdtemp(join(tmpdir(), 'dovia-image-incomplete-test-'))
  const downloadDir = join(tempRoot, 'downloads')
  const app = createApp({
    accessKey: ACCESS_KEY,
    downloadDir,
    imageInspector: async () => ({ mediaType: 'image', images: [{ extension: 'png' }, { extension: 'png' }] }),
    imageDownloader: async (_platform, _url, options) => {
      const onlyFile = join(options.outputDir, 'only.png')
      await mkdir(options.outputDir, { recursive: true })
      await writeFile(onlyFile, Buffer.concat([PNG_SIGNATURE, Buffer.alloc(12)]))
      return { files: [{ path: onlyFile, fileName: 'only.png' }] }
    },
  })
  await app.locals.ready
  const server = app.listen(0, '127.0.0.1')
  await new Promise((resolve) => server.once('listening', resolve))
  const baseUrl = `http://127.0.0.1:${server.address().port}`
  const headers = { 'content-type': 'application/json', 'x-dovia-key': ACCESS_KEY }
  t.after(async () => {
    app.locals.close()
    await new Promise((resolve) => server.close(resolve))
    await rm(tempRoot, { recursive: true, force: true })
  })

  const inspected = await fetch(`${baseUrl}/api/inspect`, {
    method: 'POST', headers,
    body: JSON.stringify({ url: 'https://www.instagram.com/p/incomplete/' }),
  }).then((response) => response.json())
  const created = await fetch(`${baseUrl}/api/download`, {
    method: 'POST', headers,
    body: JSON.stringify({ inspectId: inspected.inspectId, mediaType: 'image', imageIndex: 0 }),
  }).then((response) => response.json())
  const job = await waitForJob(baseUrl, headers, created.id)
  assert.equal(job.status, 'failed')
  assert.equal(job.error.code, 'IMAGE_OUTPUT_INCOMPLETE')
})
