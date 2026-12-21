import { spawn } from 'node:child_process'
import { copyFile, mkdir, mkdtemp, open, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { basename, dirname, extname, join, relative, resolve, sep } from 'node:path'
import { tmpdir } from 'node:os'

const IMAGE_EXTENSIONS = new Set(['.jpg', '.jpeg', '.png', '.webp', '.gif'])
const MAX_IMAGE_COUNT = 50
const MAX_IMAGE_FILE_BYTES = 25 * 1024 * 1024
const MAX_IMAGE_TOTAL_BYTES = 250 * 1024 * 1024
const MAX_PROCESS_OUTPUT_BYTES = 8 * 1024 * 1024
const DEFAULT_PROCESS_TIMEOUT_MS = 120_000
const ZIP_SCRIPT = [
  'import json, os, sys, zipfile',
  'payload = json.load(sys.stdin)',
  'missing = [item for item in payload["files"] if not os.path.isfile(item["path"])]',
  'if missing:',
  '    print("ZIP_SOURCE_MISSING", file=sys.stderr)',
  '    sys.exit(2)',
  'with zipfile.ZipFile(payload["archivePath"], "w", compression=zipfile.ZIP_DEFLATED, compresslevel=6) as archive:',
  '    for index, item in enumerate(payload["files"], start=1):',
  '        extension = os.path.splitext(item["path"])[1].lower()',
  '        if extension not in (".jpg", ".jpeg", ".png", ".webp", ".gif"):',
  '            print("ZIP_SOURCE_INVALID", file=sys.stderr)',
  '            sys.exit(3)',
  '        # Entry names are sanitized in Node before crossing the process boundary.',
  '        # Keep the creator-based name while rejecting path separators and invalid characters.',
  '        entry_name = os.path.basename(item.get("fileName") or "image-{0:02d}{1}".format(index, extension))',
  '        if not entry_name or entry_name in (".", "..") or os.path.splitext(entry_name)[1].lower() != extension:',
  '            print("ZIP_ENTRY_NAME_INVALID", file=sys.stderr)',
  '            sys.exit(4)',
  '        archive.write(item["path"], arcname=entry_name)',
].join('\n')

export class ImageDownloaderError extends Error {
  constructor(message, { code = 'IMAGE_DOWNLOAD_FAILED', status = 422, cause, retryable = false } = {}) {
    super(message, { cause })
    this.name = 'ImageDownloaderError'
    this.code = code
    this.status = status
    this.retryable = retryable
  }
}

function processError(message, code, cause, status = 422) {
  return new ImageDownloaderError(message, { code, cause, status })
}

function safeZipEntryName(input, index, extension) {
  const raw = basename(String(input || '').replace(/\\/g, '/'))
  const cleaned = raw
    .normalize('NFC')
    .replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, '')
    .replace(/[\u0000-\u001f\u007f<>:"/\\|?*]/g, '_')
    .replace(/([-_])[-_]+/g, '$1')
    .replace(/[. ]+$/g, '')
  const stem = cleaned.replace(/\.[^.]*$/, '').slice(0, 100)
  return `${stem || `image-${String(index + 1).padStart(2, '0')}`}.${extension}`
}

function runProcess(command, args, {
  signal,
  timeoutMs = DEFAULT_PROCESS_TIMEOUT_MS,
  maxOutputBytes = MAX_PROCESS_OUTPUT_BYTES,
  input = '',
  label = 'Aplikasi downloader',
} = {}) {
  return new Promise((resolvePromise, rejectPromise) => {
    if (signal?.aborted) {
      rejectPromise(processError('Proses dibatalkan.', 'ABORTED', signal.reason, 409))
      return
    }

    let child
    try {
      child = spawn(command, args, {
        windowsHide: true,
        shell: false,
        stdio: ['pipe', 'pipe', 'pipe'],
      })
    } catch (cause) {
      rejectPromise(processError(`${label} tidak dapat dijalankan.`, 'IMAGE_TOOL_START_FAILED', cause, 503))
      return
    }

    let stdout = ''
    let stderr = ''
    let outputSize = 0
    let settled = false
    let timedOut = false
    let overflow = false
    let killTimer = null

    const cleanup = () => {
      clearTimeout(timeoutTimer)
      if (killTimer) clearTimeout(killTimer)
      signal?.removeEventListener('abort', abortHandler)
    }
    const finish = (callback, value) => {
      if (settled) return
      settled = true
      cleanup()
      callback(value)
    }
    const terminate = () => {
      if (child.exitCode !== null || child.signalCode !== null) return
      child.kill('SIGTERM')
      killTimer = setTimeout(() => {
        if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
      }, 1500)
      killTimer.unref?.()
    }
    const abortHandler = () => {
      terminate()
      finish(rejectPromise, processError(`${label} dibatalkan.`, 'ABORTED', signal.reason, 409))
    }
    const timeoutTimer = setTimeout(() => {
      timedOut = true
      terminate()
    }, timeoutMs)
    timeoutTimer.unref?.()

    child.stdout.on('data', (chunk) => {
      outputSize += chunk.length
      if (outputSize > maxOutputBytes) {
        overflow = true
        terminate()
        return
      }
      stdout += chunk.toString('utf8')
    })
    child.stderr.on('data', (chunk) => {
      if (stderr.length < 64 * 1024) stderr += chunk.toString('utf8').slice(0, 64 * 1024 - stderr.length)
    })
    child.once('error', (cause) => {
      if (cause?.code === 'ENOENT') {
        finish(rejectPromise, processError(`${label} tidak ditemukan. Periksa instalasi dan PATH.`, 'IMAGE_TOOL_NOT_FOUND', cause, 503))
      } else {
        finish(rejectPromise, processError(`${label} gagal dijalankan.`, 'IMAGE_TOOL_START_FAILED', cause, 503))
      }
    })
    child.once('close', (code) => {
      if (settled) return
      if (signal?.aborted) {
        finish(rejectPromise, processError(`${label} dibatalkan.`, 'ABORTED', signal.reason, 409))
      } else if (timedOut) {
        finish(rejectPromise, processError(`${label} melewati batas waktu.`, 'IMAGE_TOOL_TIMEOUT', null, 504))
      } else if (overflow) {
        finish(rejectPromise, processError(`Output ${label} terlalu besar.`, 'IMAGE_TOOL_OUTPUT_TOO_LARGE', null, 502))
      } else if (code !== 0) {
        const detail = stderr.trim().split(/\r?\n/).filter(Boolean).slice(-3).join(' ').slice(0, 260)
        const message = detail || `${label} berhenti dengan kode ${code}.`
        finish(rejectPromise, processError(message, 'IMAGE_TOOL_FAILED', null, 422))
      } else {
        finish(resolvePromise, { stdout, stderr, code })
      }
    })

    signal?.addEventListener('abort', abortHandler, { once: true })
    if (input) child.stdin.end(input)
    else child.stdin.end()
  })
}

export function parseJsonOutput(stdout, label) {
  const content = String(stdout || '').trim()
  if (!content) throw processError(`${label} tidak mengembalikan metadata.`, 'IMAGE_METADATA_EMPTY')
  try {
    return JSON.parse(content)
  } catch (wholeOutputError) {
    // gallery-dl can emit one JSON message per line. Accept both a single
    // JSON document and its newline-delimited message stream.
    const records = content.split(/\r?\n/).filter(Boolean)
    if (records.length > 1) {
      try {
        return records.map((record) => JSON.parse(record))
      } catch (lineError) {
        throw processError(`${label} mengembalikan JSON yang tidak valid.`, 'IMAGE_METADATA_INVALID', lineError)
      }
    }
    throw processError(`${label} mengembalikan JSON yang tidak valid.`, 'IMAGE_METADATA_INVALID', wholeOutputError)
  }
}

function safeInstagramMediaUrl(value) {
  try {
    const url = new URL(String(value || ''))
    if (url.protocol !== 'https:' || url.username || url.password || url.port) return null
    const host = url.hostname.toLowerCase()
    const allowed = host.endsWith('.fbcdn.net') || host.endsWith('.cdninstagram.com')
    return allowed ? url : null
  } catch {
    return null
  }
}

function isImageExtension(value) {
  return IMAGE_EXTENSIONS.has(`.${String(value || '').toLowerCase().replace(/^\./, '')}`)
}

function safePreviewUrl(value, platform) {
  try {
    const url = new URL(String(value || ''))
    if (url.protocol !== 'https:') return null
    const host = url.hostname.toLowerCase()
    const allowed = platform === 'instagram'
      ? ['.fbcdn.net', '.cdninstagram.com'].some((suffix) => host.endsWith(suffix))
      : ['.tiktokcdn.com', '.tiktokcdn-us.com', '.tiktokv.com', '.byteoversea.com'].some((suffix) => host.endsWith(suffix))
    return allowed ? url.toString() : null
  } catch {
    return null
  }
}

export function mapInstagramMetadata(payload) {
  const entries = Array.isArray(payload?.entries) ? payload.entries : []
  const imageEntries = entries.filter((entry) => entry?.kind === 'image')
  const videoEntries = entries.filter((entry) => entry?.kind === 'video')
  const sourceEntries = entries.length
    ? imageEntries
    : (Array.isArray(payload?.images) ? payload.images.map((item) => ({ kind: 'image', formats: [item] })) : [])

  if (videoEntries.length && imageEntries.length) {
    return { mediaType: 'mixed', title: payload.title || '', author: payload.uploader || '', images: [] }
  }
  if (payload?.type === 'video' || videoEntries.length) {
    return { mediaType: 'video', title: payload.title || '', author: payload.uploader || '', images: [] }
  }
  if (!['image', 'carousel'].includes(payload?.type) || sourceEntries.length === 0) {
    throw processError('Postingan Instagram tidak berisi gambar yang didukung.', 'NO_IMAGES_FOUND')
  }

  const images = sourceEntries.slice(0, MAX_IMAGE_COUNT).map((entry, index) => {
    const formats = Array.isArray(entry?.formats) ? entry.formats : []
    const safeFormats = formats.map((format) => ({
      format,
      url: safeInstagramMediaUrl(format?.url),
    })).filter((item) => item.url)
    const selected = safeFormats.find((item) => isImageExtension(extname(item.url.pathname))) || safeFormats[0]
    const selectedUrl = selected?.url || null
    const extension = selectedUrl ? extname(selectedUrl.pathname).slice(1).toLowerCase() : ''
    return {
      index,
      extension: isImageExtension(extension) ? extension : 'jpg',
      width: Number(selected?.format?.width) || null,
      height: Number(selected?.format?.height) || null,
      previewUrl: safePreviewUrl(selectedUrl?.toString(), 'instagram'),
      // Keep the CDN source server-side so downloads use the exact URLs
      // returned by Inspect instead of extracting the post a second time.
      downloadUrl: selectedUrl?.toString() || null,
    }
  })

  if (sourceEntries.length > MAX_IMAGE_COUNT) {
    throw processError(`Postingan berisi lebih dari ${MAX_IMAGE_COUNT} gambar.`, 'IMAGE_COUNT_LIMIT')
  }
  return {
    mediaType: 'image',
    title: payload.title || 'Instagram Image',
    author: payload.uploader || '',
    thumbnail: safePreviewUrl(payload.thumbnail, 'instagram') || images[0]?.previewUrl || null,
    images,
  }
}

export function mapGalleryDlMetadata(payload) {
  if (!Array.isArray(payload)) throw processError('gallery-dl mengembalikan struktur metadata yang tidak dikenal.', 'IMAGE_METADATA_INVALID')
  const messages = Array.isArray(payload) && [2, 3].includes(payload[0]) ? [payload] : payload
  const directoryMessage = messages.find((item) => Array.isArray(item) && item[0] === 2)
  const directoryMetadata = directoryMessage?.[2] ?? directoryMessage?.[1]
  const post = directoryMetadata && typeof directoryMetadata === 'object' ? directoryMetadata : {}
  const postType = String(post.post_type || post.type || '').toLowerCase()
  if (postType === 'video') {
    return { mediaType: 'video', title: post.title || '', author: post.user || '', images: [] }
  }

  const urlMessages = messages.filter((item) => Array.isArray(item) && item[0] === 3)
  const imageMessages = urlMessages.filter((item) => {
    const metadata = item[2] || {}
    return isImageExtension(metadata.extension || extname(String(item[1] || '').split('?')[0]).slice(1))
  })
  if (postType !== 'image' && imageMessages.length === 0) {
    throw processError('Tautan TikTok bukan photo post yang didukung.', 'NO_IMAGES_FOUND')
  }
  if (imageMessages.length === 0) throw processError('TikTok tidak mengembalikan gambar.', 'NO_IMAGES_FOUND')
  if (imageMessages.length > MAX_IMAGE_COUNT) throw processError(`Postingan berisi lebih dari ${MAX_IMAGE_COUNT} gambar.`, 'IMAGE_COUNT_LIMIT')

  const images = imageMessages.map((item, index) => {
    const metadata = item[2] || {}
    const extension = String(metadata.extension || extname(String(item[1] || '').split('?')[0]).slice(1)).toLowerCase()
    return {
      index,
      extension: isImageExtension(extension) ? extension : 'jpg',
      width: Number(metadata.width) || null,
      height: Number(metadata.height) || null,
      previewUrl: safePreviewUrl(item[1], 'tiktok'),
    }
  })

  return {
    mediaType: 'image',
    title: post.title || post.desc || 'TikTok Photo Post',
    author: post.user || post.author || '',
    thumbnail: images[0]?.previewUrl || null,
    images,
  }
}

export async function inspectImageLink(platform, url, { signal, timeoutMs = 90_000 } = {}) {
  if (!['instagram', 'tiktok'].includes(platform)) {
    throw processError('Platform image downloader tidak didukung.', 'IMAGE_PLATFORM_UNSUPPORTED', null, 400)
  }

  if (platform === 'instagram') {
    const command = process.env.DOVIA_PARTH_DL_BIN || 'parth-dl'
    const { stdout } = await runProcess(command, ['--json', url], {
      signal,
      timeoutMs,
      label: 'parth-dl',
    })
    const payload = parseJsonOutput(stdout, 'parth-dl')
    return mapInstagramMetadata(payload)
  }

  const command = process.env.DOVIA_GALLERY_DL_BIN || 'gallery-dl'
  const { stdout } = await runProcess(command, [
    '--quiet', '--no-input', '--dump-json',
    '-o', 'extractor.tiktok.photos=true',
    '-o', 'extractor.tiktok.audio=false',
    '-o', 'extractor.tiktok.videos=false',
    url,
  ], { signal, timeoutMs, label: 'gallery-dl' })
  const payload = parseJsonOutput(stdout, 'gallery-dl')
  return mapGalleryDlMetadata(payload)
}

function detectImageType(buffer) {
  if (buffer.length >= 8 && buffer.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'png'
  if (buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return 'jpg'
  if (buffer.length >= 6 && ['GIF87a', 'GIF89a'].includes(buffer.subarray(0, 6).toString('ascii'))) return 'gif'
  if (buffer.length >= 12 && buffer.subarray(0, 4).toString('ascii') === 'RIFF' && buffer.subarray(8, 12).toString('ascii') === 'WEBP') return 'webp'
  return ''
}

function waitForRetry(delayMs, signal) {
  return new Promise((resolvePromise, rejectPromise) => {
    if (signal?.aborted) {
      rejectPromise(processError('Proses dibatalkan.', 'ABORTED', signal.reason, 409))
      return
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', abortHandler)
      resolvePromise()
    }, delayMs)
    timer.unref?.()
    const abortHandler = () => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', abortHandler)
      rejectPromise(processError('Proses dibatalkan.', 'ABORTED', signal.reason, 409))
    }
    signal?.addEventListener('abort', abortHandler, { once: true })
  })
}

async function fetchInstagramCdnResponse(sourceUrl, { fetchImpl, signal, timeoutMs = 30_000 } = {}) {
  let currentUrl = safeInstagramMediaUrl(sourceUrl)
  if (!currentUrl) throw processError('Sumber gambar Instagram tidak valid atau bukan CDN yang didukung.', 'IMAGE_SOURCE_URL_INVALID')

  for (let redirectCount = 0; redirectCount <= 5; redirectCount += 1) {
    const requestSignal = signal
      ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)])
      : AbortSignal.timeout(timeoutMs)
    const response = await fetchImpl(currentUrl.toString(), {
      method: 'GET',
      redirect: 'manual',
      signal: requestSignal,
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120 Safari/537.36',
        Accept: 'image/avif,image/webp,image/apng,image/*,*/*;q=0.8',
        Referer: 'https://www.instagram.com/',
      },
      // The combined signal covers both user cancellation and stalled CDN
      // requests without introducing cookies.
    })

    if ([301, 302, 303, 307, 308].includes(response.status)) {
      const location = response.headers.get('location')
      await response.body?.cancel().catch(() => {})
      if (!location || redirectCount === 5) {
        throw processError('Sumber gambar Instagram terlalu banyak mengalihkan permintaan.', 'IMAGE_REDIRECT_INVALID')
      }
      currentUrl = safeInstagramMediaUrl(new URL(location, currentUrl).toString())
      if (!currentUrl) throw processError('Pengalihan gambar Instagram menuju host yang tidak diizinkan.', 'IMAGE_SOURCE_URL_INVALID')
      continue
    }
    return response
  }

  throw processError('Tidak dapat membuka sumber gambar Instagram.', 'IMAGE_SOURCE_FAILED')
}

async function readResponseBufferLimited(response, maxBytes, signal) {
  if (!response.body?.getReader) {
    const buffer = Buffer.from(await response.arrayBuffer())
    if (buffer.length > maxBytes) throw processError('Ukuran gambar melebihi batas 25 MB.', 'IMAGE_FILE_TOO_LARGE')
    return buffer
  }

  const reader = response.body.getReader()
  const chunks = []
  let total = 0
  try {
    while (true) {
      if (signal?.aborted) throw processError('Proses dibatalkan.', 'ABORTED', signal.reason, 409)
      const { done, value } = await reader.read()
      if (done) break
      const chunk = Buffer.from(value)
      total += chunk.length
      if (total > maxBytes) {
        await reader.cancel().catch(() => {})
        throw processError('Ukuran gambar melebihi batas 25 MB.', 'IMAGE_FILE_TOO_LARGE')
      }
      chunks.push(chunk)
    }
  } finally {
    reader.releaseLock()
  }
  return Buffer.concat(chunks, total)
}

async function downloadInstagramImagesFromInspect(expectedImages, outputDir, {
  signal,
  onProgress,
  fetchImpl = globalThis.fetch,
  timeoutMs = 30_000,
} = {}) {
  if (typeof fetchImpl !== 'function') {
    throw processError('Runtime Node.js tidak menyediakan fetch untuk mengunduh gambar.', 'IMAGE_FETCH_UNAVAILABLE', null, 503)
  }
  if (!Array.isArray(expectedImages) || expectedImages.length === 0 || expectedImages.some((item) => !safeInstagramMediaUrl(item?.downloadUrl))) {
    throw processError('URL gambar dari hasil Inspect tidak lengkap. Silakan Inspect ulang.', 'IMAGE_METADATA_INCOMPLETE')
  }
  if (expectedImages.length > MAX_IMAGE_COUNT) {
    throw processError(`Postingan berisi lebih dari ${MAX_IMAGE_COUNT} gambar.`, 'IMAGE_COUNT_LIMIT')
  }

  const files = new Array(expectedImages.length)
  const failures = []
  let cursor = 0
  let completed = 0
  let totalBytes = 0

  const worker = async () => {
    while (cursor < expectedImages.length) {
      const index = cursor
      cursor += 1
      const image = expectedImages[index]
      let lastError = null

      for (let attempt = 0; attempt < 3; attempt += 1) {
        try {
          if (signal?.aborted) throw processError('Proses dibatalkan.', 'ABORTED', signal.reason, 409)
          const response = await fetchInstagramCdnResponse(image.downloadUrl, { fetchImpl, signal, timeoutMs })
          if (!response.ok) {
            const status = response.status
            await response.body?.cancel().catch(() => {})
            const error = processError(
              status === 403 || status === 404 || status === 410
                ? 'URL gambar Instagram sudah kedaluwarsa atau tidak dapat diakses.'
                : `CDN Instagram mengembalikan HTTP ${status}.`,
              'IMAGE_SOURCE_HTTP_ERROR',
              null,
              status === 429 ? 429 : 502,
            )
            error.retryable = status === 429 || status >= 500
            throw error
          }

          const declaredLength = Number(response.headers.get('content-length'))
          if (Number.isFinite(declaredLength) && declaredLength > MAX_IMAGE_FILE_BYTES) {
            await response.body?.cancel().catch(() => {})
            throw processError('Ukuran salah satu gambar melebihi batas 25 MB.', 'IMAGE_FILE_TOO_LARGE')
          }

          const buffer = await readResponseBufferLimited(response, MAX_IMAGE_FILE_BYTES, signal)
          if (buffer.length === 0 || buffer.length > MAX_IMAGE_FILE_BYTES) {
            throw processError('Ukuran gambar tidak valid atau melebihi batas 25 MB.', 'IMAGE_FILE_TOO_LARGE')
          }
          const detectedType = detectImageType(buffer)
          if (!detectedType) throw processError('CDN tidak mengirim data gambar yang valid.', 'IMAGE_CONTENT_INVALID')

          totalBytes += buffer.length
          if (totalBytes > MAX_IMAGE_TOTAL_BYTES) {
            throw processError('Total ukuran gambar melebihi batas 250 MB.', 'IMAGE_OUTPUT_LIMIT')
          }

          const extension = detectedType === 'jpg' ? 'jpg' : detectedType
          const filePath = join(outputDir, `image-${String(index + 1).padStart(2, '0')}.${extension}`)
          await writeFile(filePath, buffer, { flag: 'w' })
          if (!await validateImageFile(filePath)) {
            await rm(filePath, { force: true }).catch(() => {})
            throw processError('Gambar hasil unduhan tidak lolos validasi.', 'IMAGE_CONTENT_INVALID')
          }

          files[index] = {
            index,
            path: filePath,
            fileName: basename(filePath),
            extension,
            size: buffer.length,
          }
          lastError = null
          break
        } catch (error) {
          lastError = error
          const retryable = error?.retryable === true || error instanceof TypeError
          if (signal?.aborted || error?.code === 'ABORTED' || !retryable || attempt === 2) break
          await waitForRetry(700 * (attempt + 1), signal)
        }
      }

      if (lastError) failures.push({ index, error: lastError })
      completed += 1
      onProgress?.({
        percent: 10 + Math.round((completed / expectedImages.length) * 75),
        stage: 'download',
        message: `Mengunduh gambar ${completed}/${expectedImages.length}...`,
      })
    }
  }

  await Promise.all(Array.from({ length: Math.min(2, expectedImages.length) }, () => worker()))
  if (signal?.aborted) throw processError('Proses dibatalkan.', 'ABORTED', signal.reason, 409)
  const downloadedFiles = files.filter(Boolean)
  if (failures.length || downloadedFiles.length !== expectedImages.length) {
    const count = downloadedFiles.length
    throw processError(
      `Instagram berhasil mengunduh ${count} dari ${expectedImages.length} gambar dari hasil Inspect. Coba Inspect ulang atau ulangi download.`,
      'IMAGE_OUTPUT_INCOMPLETE',
      failures[0]?.error || null,
    )
  }

  return { files: downloadedFiles, totalBytes }
}

export async function validateImageFile(filePath) {
  const extension = extname(filePath).toLowerCase()
  if (!IMAGE_EXTENSIONS.has(extension)) return false
  const fileStat = await stat(filePath)
  if (!fileStat.isFile() || fileStat.size <= 0 || fileStat.size > MAX_IMAGE_FILE_BYTES) return false
  const handle = await open(filePath, 'r')
  try {
    const header = Buffer.alloc(16)
    const { bytesRead } = await handle.read(header, 0, header.length, 0)
    const detected = detectImageType(header.subarray(0, bytesRead))
    return Boolean(detected && (extension === '.jpeg' ? detected === 'jpg' : extension.slice(1) === detected))
  } finally {
    await handle.close()
  }
}

async function collectImageFiles(directory) {
  const root = resolve(directory)
  const files = []
  async function visit(current, depth = 0) {
    if (depth > 2) return
    const entries = await readdir(current, { withFileTypes: true })
    for (const entry of entries) {
      const filePath = resolve(current, entry.name)
      const rel = relative(root, filePath)
      if (rel.startsWith(`..${sep}`) || rel === '..' || resolve(root, rel) !== filePath) continue
      if (entry.isDirectory()) {
        await visit(filePath, depth + 1)
      } else if (entry.isFile() && IMAGE_EXTENSIONS.has(extname(entry.name).toLowerCase())) {
        files.push(filePath)
      }
    }
  }
  await visit(root)
  return files.sort((left, right) => left.localeCompare(right, undefined, { numeric: true, sensitivity: 'base' }))
}

export async function downloadImageCollection(platform, url, { outputDir, signal, onProgress, timeoutMs = 180_000, expectedImageCount = null, expectedImages = null, processRunner = runProcess, fetchImpl = globalThis.fetch } = {}) {
  if (!['instagram', 'tiktok'].includes(platform)) {
    throw processError('Platform image downloader tidak didukung.', 'IMAGE_PLATFORM_UNSUPPORTED', null, 400)
  }
  if (!outputDir) throw processError('Folder sementara gambar tidak ditentukan.', 'IMAGE_OUTPUT_INVALID', null, 500)
  await mkdir(outputDir, { recursive: true })
  onProgress?.({ percent: 5, stage: 'extract', message: 'Mengambil data gambar...' })

  let files = []
  let totalBytes = 0
  const collectValidatedFiles = async () => {
    const candidates = await collectImageFiles(outputDir)
    const validFiles = []
    let currentTotalBytes = 0
    for (const filePath of candidates) {
      if (!await validateImageFile(filePath)) {
        await rm(filePath, { force: true }).catch(() => {})
        continue
      }
      const fileStat = await stat(filePath)
      currentTotalBytes += fileStat.size
      if (validFiles.length >= MAX_IMAGE_COUNT || currentTotalBytes > MAX_IMAGE_TOTAL_BYTES) {
        throw processError('Hasil download melebihi batas jumlah atau ukuran gambar Dovia.', 'IMAGE_OUTPUT_LIMIT')
      }
      validFiles.push({
        path: filePath,
        fileName: basename(filePath),
        extension: extname(filePath).slice(1).toLowerCase(),
        size: fileStat.size,
      })
    }
    return { files: validFiles, totalBytes: currentTotalBytes }
  }

  if (platform === 'instagram') {
    const expected = Number.isInteger(expectedImageCount) && expectedImageCount > 0
      ? expectedImageCount
      : null

    // Prefer the exact media URLs captured by Inspect. Re-running the post
    // extractor at download time can return a different partial carousel
    // when Instagram changes its logged-out response or rate-limits metadata.
    if (Array.isArray(expectedImages) && expectedImages.length > 0) {
      if (expected !== null && expectedImages.length !== expected) {
        throw processError('Jumlah URL gambar dari hasil Inspect tidak konsisten. Silakan Inspect ulang.', 'IMAGE_METADATA_INCOMPLETE')
      }
      const downloaded = await downloadInstagramImagesFromInspect(expectedImages, outputDir, {
        signal,
        onProgress,
        fetchImpl,
        timeoutMs: Math.min(timeoutMs, 30_000),
      })
      files = downloaded.files
      totalBytes = downloaded.totalBytes
    } else {
      // Compatibility fallback for internal callers that do not have cached
      // Inspect metadata. The app server always supplies expectedImages.
      const command = process.env.DOVIA_PARTH_DL_BIN || 'parth-dl'
      await processRunner(command, ['-P', outputDir, url], {
        signal,
        timeoutMs,
        maxOutputBytes: 2 * 1024 * 1024,
        label: 'parth-dl',
      })
      const collected = await collectValidatedFiles()
      files = collected.files
      totalBytes = collected.totalBytes
      if (expected !== null && files.length !== expected) {
        throw processError(`Instagram berhasil mengunduh ${files.length} dari ${expected} gambar. Silakan Inspect ulang.`, 'IMAGE_OUTPUT_INCOMPLETE')
      }
    }
  } else {
    const command = process.env.DOVIA_GALLERY_DL_BIN || 'gallery-dl'
    await processRunner(command, [
      '--quiet', '--no-input', '--windows-filenames', '-D', outputDir,
      '-o', 'extractor.tiktok.photos=true',
      '-o', 'extractor.tiktok.audio=false',
      '-o', 'extractor.tiktok.videos=false',
      url,
    ], {
      signal,
      timeoutMs,
      maxOutputBytes: 2 * 1024 * 1024,
      label: 'gallery-dl',
    })
    const collected = await collectValidatedFiles()
    files = collected.files
    totalBytes = collected.totalBytes
  }

  if (files.length === 0) throw processError('Tidak ada file gambar valid yang berhasil diunduh.', 'NO_VALID_IMAGES')

  onProgress?.({ percent: 90, stage: 'ready', message: 'Menyiapkan hasil gambar...' })
  return { ok: true, outputDir: resolve(outputDir), files, totalBytes }
}

export async function createImageArchive(files, archivePath, { signal, timeoutMs = 60_000 } = {}) {
  if (!Array.isArray(files) || files.length === 0) throw processError('Tidak ada gambar untuk dimasukkan ke ZIP.', 'ZIP_EMPTY')

  const resolvedArchivePath = resolve(archivePath)
  const pythonCommand = process.env.DOVIA_PYTHON || (process.platform === 'win32' ? 'py' : 'python3')
  const pythonArgs = process.platform === 'win32' && !process.env.DOVIA_PYTHON
    ? ['-3', '-c', ZIP_SCRIPT]
    : ['-c', ZIP_SCRIPT]
  let stagingDirectory = ''

  try {
    await mkdir(dirname(resolvedArchivePath), { recursive: true })
    // Stage files under short, predictable paths before invoking Python.
    // This avoids Windows path/filename edge cases in the external ZIP process.
    stagingDirectory = await mkdtemp(join(tmpdir(), 'dovia-zip-'))
    const normalizedFiles = []

    for (const [index, file] of files.entries()) {
      const filePath = resolve(file?.path || '')
      let fileStat
      try {
        fileStat = await stat(filePath)
      } catch (cause) {
        throw processError(`Gambar ke-${index + 1} tidak lagi tersedia untuk dibuat ZIP. Silakan Inspect dan download ulang.`, 'ZIP_SOURCE_MISSING', cause, 410)
      }
      if (!fileStat.isFile() || fileStat.size <= 0) {
        throw processError(`Gambar ke-${index + 1} bukan file yang valid untuk dibuat ZIP.`, 'ZIP_SOURCE_INVALID', null, 422)
      }

      const extension = extname(filePath).toLowerCase()
      if (!IMAGE_EXTENSIONS.has(extension)) {
        throw processError(`Format gambar ke-${index + 1} tidak didukung untuk ZIP.`, 'ZIP_SOURCE_INVALID', null, 422)
      }

      const stagedPath = join(stagingDirectory, `image-${String(index + 1).padStart(2, '0')}${extension}`)
      try {
        await copyFile(filePath, stagedPath)
      } catch (cause) {
        throw processError(`Gambar ke-${index + 1} gagal disiapkan untuk ZIP. Silakan coba lagi.`, 'ZIP_SOURCE_MISSING', cause, 410)
      }

      const stagedStat = await stat(stagedPath).catch((cause) => {
        throw processError(`Gambar ke-${index + 1} gagal disiapkan untuk ZIP.`, 'ZIP_SOURCE_MISSING', cause, 410)
      })
      if (!stagedStat.isFile() || stagedStat.size !== fileStat.size) {
        throw processError(`Salinan gambar ke-${index + 1} tidak lengkap.`, 'ZIP_SOURCE_INVALID', null, 422)
      }

      // Forward only a sanitized, path-free archive member name. This keeps
      // creator-based names while preventing invalid Unicode and path traversal.
      normalizedFiles.push({
        path: stagedPath,
        fileName: safeZipEntryName(file?.fileName, index, extension.slice(1)),
      })
    }

    const stagedArchivePath = join(stagingDirectory, 'Dovia-Images.zip')
    try {
      await runProcess(pythonCommand, pythonArgs, {
        signal,
        timeoutMs,
        maxOutputBytes: 1024 * 1024,
        input: JSON.stringify({
          archivePath: stagedArchivePath,
          files: normalizedFiles,
        }),
        label: 'Python ZIP',
      })
    } catch (cause) {
      if (cause?.code === 'IMAGE_TOOL_FAILED') {
        throw processError('Python gagal membuat arsip ZIP. Coba ulangi download ZIP; nama file gambar sumber tidak digunakan sebagai nama di dalam arsip.', 'ZIP_CREATE_FAILED', cause, 422)
      }
      throw cause
    }

    const stagedArchiveStat = await stat(stagedArchivePath).catch((cause) => {
      throw processError('Arsip ZIP tidak berhasil dibuat.', 'ZIP_CREATE_FAILED', cause)
    })
    if (!stagedArchiveStat.isFile() || stagedArchiveStat.size <= 0) {
      throw processError('Arsip ZIP tidak berhasil dibuat.', 'ZIP_CREATE_FAILED')
    }

    await copyFile(stagedArchivePath, resolvedArchivePath)
    const finalArchiveStat = await stat(resolvedArchivePath).catch((cause) => {
      throw processError('Arsip ZIP tidak berhasil dipindahkan ke folder download.', 'ZIP_CREATE_FAILED', cause)
    })
    if (!finalArchiveStat.isFile() || finalArchiveStat.size !== stagedArchiveStat.size || finalArchiveStat.size <= 0) {
      throw processError('Arsip ZIP hasil download tidak lengkap.', 'ZIP_CREATE_FAILED')
    }

    return { path: resolvedArchivePath, fileName: basename(resolvedArchivePath), size: finalArchiveStat.size }
  } catch (error) {
    await rm(resolvedArchivePath, { force: true }).catch(() => {})
    throw error
  } finally {
    if (stagingDirectory) await rm(stagingDirectory, { recursive: true, force: true, maxRetries: 6, retryDelay: 250 }).catch(() => {})
  }
}
