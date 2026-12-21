import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  mapGalleryDlMetadata,
  mapInstagramMetadata,
  parseJsonOutput,
  validateImageFile,
  createImageArchive,
  downloadImageCollection,
} from '../image-downloader.js'

const instagramImageUrl = 'https://scontent.cdninstagram.com/v/t51/sample.jpg'
const tiktokImageUrl = 'https://p16-sign.tiktokcdn-us.com/sample.jpeg'

test('Instagram metadata maps a public carousel and safe image previews', () => {
  const result = mapInstagramMetadata({
    id: 'post-123',
    title: 'Demo carousel',
    uploader: 'demo-user',
    type: 'carousel',
    entries: [
      { kind: 'image', formats: [{ url: instagramImageUrl, width: 1600, height: 1200 }] },
      { kind: 'image', formats: [{ url: 'https://example.com/private.jpg', width: 800, height: 600 }] },
    ],
  })

  assert.equal(result.mediaType, 'image')
  assert.equal(result.title, 'Demo carousel')
  assert.equal(result.author, 'demo-user')
  assert.equal(result.images.length, 2)
  assert.equal(result.images[0].previewUrl, instagramImageUrl)
  assert.equal(result.images[0].downloadUrl, instagramImageUrl, 'the original CDN URL is retained for the server-side downloader')
  assert.equal(result.images[1].previewUrl, null, 'untrusted preview hosts are not exposed')
  assert.equal(result.images[1].downloadUrl, null, 'untrusted image hosts are not used as download sources')
})

test('Instagram video posts and mixed carousels are classified rather than treated as images', () => {
  assert.equal(mapInstagramMetadata({ type: 'video', entries: [{ kind: 'video', formats: [] }] }).mediaType, 'video')
  assert.equal(mapInstagramMetadata({ type: 'carousel', entries: [
    { kind: 'image', formats: [{ url: instagramImageUrl }] },
    { kind: 'video', formats: [] },
  ] }).mediaType, 'mixed')
})

test('gallery-dl metadata filters TikTok photo items and identifies video posts', () => {
  const result = mapGalleryDlMetadata([
    [2, null, { post_type: 'image', title: 'Demo photo', user: 'demo-user' }],
    [3, tiktokImageUrl, { extension: 'jpeg', width: 1080, height: 1920 }],
    [3, 'https://p16-sign.tiktokcdn-us.com/sound.mp3', { extension: 'mp3' }],
  ])
  assert.equal(result.mediaType, 'image')
  assert.equal(result.images.length, 1)
  assert.equal(result.images[0].extension, 'jpeg')
  assert.equal(result.images[0].previewUrl, tiktokImageUrl)

  const video = mapGalleryDlMetadata([[2, null, { post_type: 'video', title: 'Video post' }]])
  assert.equal(video.mediaType, 'video')
})

test('gallery-dl JSON parser accepts newline-delimited records', () => {
  const output = '[2,{"post_type":"image"}]\n[3,"https://p16-sign.tiktokcdn-us.com/a.jpg",{"extension":"jpg"}]\n'
  assert.deepEqual(parseJsonOutput(output, 'gallery-dl'), [
    [2, { post_type: 'image' }],
    [3, 'https://p16-sign.tiktokcdn-us.com/a.jpg', { extension: 'jpg' }],
  ])
})

test('image validator checks signatures without relying on filename alone', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'dovia-image-validation-'))
  t.after(() => rm(directory, { recursive: true, force: true }))

  const png = join(directory, 'image.png')
  const fakePng = join(directory, 'not-really.png')
  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
  await writeFile(png, Buffer.concat([signature, Buffer.alloc(16)]))
  await writeFile(fakePng, Buffer.from('this is not a png'))

  assert.equal(await validateImageFile(png), true)
  assert.equal(await validateImageFile(fakePng), false)
})


test('image archive builder creates a readable ZIP without an npm dependency', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'dovia-image-zip-'))
  t.after(() => rm(directory, { recursive: true, force: true }))

  const first = join(directory, 'first.png')
  const second = join(directory, 'second.jpg')
  const archivePath = join(directory, 'Dovia-Images.zip')
  await writeFile(first, Buffer.from('first-image-placeholder'))
  await writeFile(second, Buffer.from('second-image-placeholder'))

  const result = await createImageArchive([
    { path: first, fileName: '@demo-user_01.png' },
    { path: second, fileName: '@demo-user_02.jpg' },
  ], archivePath)
  const archive = await readFile(archivePath)

  assert.equal(result.path, archivePath)
  assert.equal(result.fileName, 'Dovia-Images.zip')
  assert.ok(result.size > 0)
  assert.deepEqual(archive.subarray(0, 4), Buffer.from([0x50, 0x4b, 0x03, 0x04]))
  assert.ok(archive.includes(Buffer.from('@demo-user_01.png', 'utf8')))
  assert.ok(archive.includes(Buffer.from('@demo-user_02.jpg', 'utf8')))
})

test('image archive builder reports missing source images before starting Python', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'dovia-image-zip-missing-'))
  t.after(() => rm(directory, { recursive: true, force: true }))

  await assert.rejects(
    createImageArchive([{ path: join(directory, 'missing.jpg'), fileName: 'missing.jpg' }], join(directory, 'Dovia-Images.zip')),
    { code: 'ZIP_SOURCE_MISSING' },
  )
})

test('image archive builder removes invalid UTF-16 surrogates from ZIP entry names', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'dovia-image-zip-unicode-'))
  t.after(() => rm(directory, { recursive: true, force: true }))

  const source = join(directory, 'source.png')
  const archivePath = join(directory, 'Dovia-Images.zip')
  await writeFile(source, Buffer.from('image-placeholder'))

  const result = await createImageArchive([
    { path: source, fileName: 'foto-\udc90-sampul.png' },
  ], archivePath)

  const archive = await readFile(archivePath)
  assert.equal(result.path, archivePath)
  assert.ok(result.size > 0)
  assert.ok(archive.subarray(0, 4).equals(Buffer.from([0x50, 0x4b, 0x03, 0x04])))
  assert.ok(archive.includes(Buffer.from('foto-sampul.png', 'utf8')))
  assert.equal(archive.includes(Buffer.from('\udc90', 'utf8')), false)
})


test('Instagram direct downloader reports actual count when some cached Inspect URLs fail', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'dovia-instagram-incomplete-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(16, 1)])
  const expectedImages = Array.from({ length: 8 }, (_, index) => ({
    index,
    downloadUrl: `https://scontent-${index}.cdninstagram.com/media-${index}.png`,
  }))

  await assert.rejects(downloadImageCollection('instagram', 'https://www.instagram.com/p/demo/', {
    outputDir: directory,
    expectedImageCount: 8,
    expectedImages,
    fetchImpl: async (url) => {
      const index = Number(url.match(/media-(\d+)/)?.[1])
      return index < 2
        ? new Response(png, { status: 200, headers: { 'content-type': 'image/png' } })
        : new Response('not found', { status: 404 })
    },
  }), (error) => error.code === 'IMAGE_OUTPUT_INCOMPLETE' && /2 dari 8/.test(error.message))
})

test('Instagram collection downloads all exact Inspect URLs without re-extracting the carousel', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'dovia-instagram-inspect-urls-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(32, 7)])
  const expectedImages = Array.from({ length: 8 }, (_, index) => ({
    index,
    extension: 'png',
    downloadUrl: `https://scontent-${index}.cdninstagram.com/media-${index}.png?signature=test`,
  }))
  const requested = []

  const result = await downloadImageCollection('instagram', 'https://www.instagram.com/p/demo/', {
    outputDir: directory,
    expectedImageCount: 8,
    expectedImages,
    processRunner: async () => {
      throw new Error('parth-dl must not re-extract Instagram after Inspect')
    },
    fetchImpl: async (url) => {
      requested.push(url)
      return new Response(png, { status: 200, headers: { 'content-type': 'image/png' } })
    },
  })

  assert.equal(result.files.length, 8)
  assert.equal(result.totalBytes, png.length * 8)
  assert.equal(new Set(requested).size, 8)
  assert.deepEqual(result.files.map((file) => file.fileName), [
    'image-01.png', 'image-02.png', 'image-03.png', 'image-04.png',
    'image-05.png', 'image-06.png', 'image-07.png', 'image-08.png',
  ])
})

test('Instagram direct image downloader rejects CDN URLs outside the allowlist', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'dovia-instagram-unsafe-url-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  let requested = false

  await assert.rejects(downloadImageCollection('instagram', 'https://www.instagram.com/p/demo/', {
    outputDir: directory,
    expectedImageCount: 1,
    expectedImages: [{ downloadUrl: 'https://example.com/image.png' }],
    fetchImpl: async () => {
      requested = true
      return new Response('not an image')
    },
  }), { code: 'IMAGE_METADATA_INCOMPLETE' })

  assert.equal(requested, false, 'untrusted hosts must not be requested')
})
