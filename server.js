import express from 'express'
import { timingSafeEqual, randomUUID } from 'node:crypto'
import { createReadStream, existsSync, readFileSync, statSync } from 'node:fs'
import { mkdir, rm } from 'node:fs/promises'
import { extname, resolve, sep } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { doviaDl, getVideoChoices, getAudioChoices, downloadMedia, downloadAudioMedia } from './aio.js'
import { cleanupStaleTemporaryFiles } from './temp-cleanup.js'

const ROOT_DIR = fileURLToPath(new URL('.', import.meta.url))
const DEFAULT_DOWNLOAD_DIR = resolve(ROOT_DIR, 'downloads')
const DEFAULT_TEMP_FILE_TTL_MS = 24 * 60 * 60 * 1000
const TEMP_FILE_CLEANUP_INTERVAL_MS = 60 * 60 * 1000
const PUBLIC_DIR = resolve(ROOT_DIR, 'public')
const APP_VERSION = '1.3.0'

function loadEnvFile() {
  const envPath = resolve(ROOT_DIR, '.env')
  if (!existsSync(envPath)) return
  const contents = readFileSync(envPath, 'utf8')
  for (const rawLine of contents.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line || line.startsWith('#')) continue
    const match = line.match(/^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/)
    if (!match || Object.hasOwn(process.env, match[1])) continue
    let value = match[2].trim()
    if ((value.startsWith('\"') && value.endsWith('\"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1)
    } else {
      value = value.replace(/\s+#.*$/, '').trim()
    }
    process.env[match[1]] = value
  }
}

loadEnvFile()

function configuredAccessKey() {
  // Keep the previous variable as a migration fallback for existing local .env files.
  return process.env.DOVIA_ACCESS_KEY || process.env.DOWNVIDEO_ACCESS_KEY || ''
}

function envInt(name, fallback, min, max) {
  const value = Number.parseInt(process.env[name] || '', 10)
  return Number.isFinite(value) ? Math.min(max, Math.max(min, value)) : fallback
}

function isLoopbackHost(host) {
  return ['127.0.0.1', '::1', 'localhost'].includes(String(host).toLowerCase())
}

export class ApiError extends Error {
  constructor(message, status = 400, code = 'BAD_REQUEST') {
    super(message)
    this.status = status
    this.code = code
  }
}

/** Accept only supported public video URLs. No arbitrary URL fetching is exposed. */
export function validateSupportedVideoUrl(input) {
  if (typeof input !== 'string' || !input.trim() || input.length > 4096) {
    throw new ApiError('URL video wajib diisi dan maksimal 4096 karakter.', 400, 'INVALID_URL')
  }

  let url
  try {
    url = new URL(input.trim())
  } catch {
    throw new ApiError('Format URL tidak valid.', 400, 'INVALID_URL')
  }

  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.port) {
    throw new ApiError('Gunakan URL HTTP/HTTPS publik tanpa kredensial atau port khusus.', 400, 'INVALID_URL')
  }

  const host = url.hostname.toLowerCase().replace(/^www\./, '')
  if (!host || host === 'localhost' || host.endsWith('.local') || /^\d+(?:\.\d+){3}$/.test(host)) {
    throw new ApiError('Host URL tidak diizinkan.', 400, 'UNSUPPORTED_HOST')
  }

  const isHost = (domain) => host === domain || host.endsWith(`.${domain}`)
  let platform = ''

  if (host === 'youtu.be' || isHost('youtube.com')) {
    const isShort = host === 'youtu.be' && url.pathname.split('/').filter(Boolean).length >= 1
    const isVideoPath = /^\/(watch|shorts\/|live\/|embed\/)/i.test(url.pathname)
    if (!isShort && !isVideoPath) throw new ApiError('URL YouTube harus berupa link video, Shorts, atau live.', 400, 'INVALID_VIDEO_URL')
    platform = 'youtube'
  } else if (isHost('tiktok.com')) {
    const isShortShareHost = ['vm.tiktok.com', 'vt.tiktok.com'].includes(url.hostname.toLowerCase())
    const isShortSharePath = isShortShareHost && /^\/[A-Za-z0-9_-]+\/?$/.test(url.pathname)
    const isVideoPath = /^\/(?:@[^/]+\/video\/|video\/|t\/)/i.test(url.pathname) || isShortSharePath
    if (!isVideoPath) throw new ApiError('URL TikTok harus berupa link video.', 400, 'INVALID_VIDEO_URL')
    platform = 'tiktok'
  } else if (isHost('instagram.com') || isHost('instagr.am')) {
    const isVideoPath = /^\/(?:p|reel|reels|tv)\//i.test(url.pathname)
    if (!isVideoPath) throw new ApiError('URL Instagram harus berupa postingan atau Reel.', 400, 'INVALID_VIDEO_URL')
    platform = 'instagram'
  } else {
    throw new ApiError('Platform belum didukung. Gunakan YouTube, TikTok, atau Instagram.', 400, 'UNSUPPORTED_PLATFORM')
  }

  return { url: url.toString(), platform }
}

function safeMessage(error) {
  const message = String(error?.message || 'Terjadi kesalahan pada server.')
    .replace(/https?:\/\/[^\s\"'<>]+/gi, '[URL]')
    .replace(/(cookie|authorization|token|signature|sig|secret)=([^&\s]+)/gi, '$1=[REDACTED]')
  return message.length > 500 ? `${message.slice(0, 497)}...` : message
}

function safeMediaFileName(input, extension = 'mp4') {
  const normalizedExtension = extension === 'mp3' ? 'mp3' : 'mp4'
  const fallback = `Dovia.${normalizedExtension}`
  const raw = String(input || fallback).replace(/\\/g, '/').split('/').pop() || fallback
  const cleaned = raw.replace(/[\u0000-\u001f\u007f]/g, '').trim()
  const stem = cleaned.replace(/\.[^.]*$/, '')
    .replace(/[<>:\"/\\|?*]/g, '_')
    .replace(/[. ]+$/g, '')
    .slice(0, 120)
  const safeStem = stem && !/^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i.test(stem) ? stem : 'Dovia'
  return `${safeStem}.${normalizedExtension}`
}

function encodeRFC5987(value) {
  return encodeURIComponent(value).replace(/[!'()*]/g, (character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`)
}

/** Stream a validated media file as an attachment without buffering it in memory. */
function streamAttachmentDownload(res, filePath, fileName, extension, onResponseFinished, onSourceClosedAfterResponse, next) {
  try {
    const size = statSync(filePath).size
    const safeName = safeMediaFileName(fileName, extension)
    const asciiName = safeName.replace(/[^\x20-\x7e]/g, '_').replace(/[\"\\]/g, '_')
    const encodedName = encodeRFC5987(safeName)
    const stream = createReadStream(filePath)

    res.status(200)
    res.setHeader('Content-Type', extension === 'mp3' ? 'audio/mpeg' : 'video/mp4')
    res.setHeader('Content-Disposition', `attachment; filename=\"${asciiName}\"; filename*=UTF-8''${encodedName}`)
    res.setHeader('Content-Length', String(size))
    res.setHeader('Cache-Control', 'private, no-store, max-age=0')
    res.setHeader('X-Content-Type-Options', 'nosniff')

    // Mark the transfer as served as soon as Node finishes writing the HTTP
    // response. Keep file deletion separate: on Windows the source stream may
    // still hold the file handle until its own `close` event.
    let responseFinished = false
    let sourceClosed = false
    let finalized = false
    const finalizeCleanupIfReady = () => {
      if (!responseFinished || !sourceClosed || finalized) return
      finalized = true
      Promise.resolve(onSourceClosedAfterResponse?.()).catch((error) => {
        console.error('[Dovia:download-cleanup]', error?.message || error)
      })
    }

    res.once('finish', () => {
      responseFinished = true
      try {
        onResponseFinished?.()
      } catch (error) {
        console.error('[Dovia:download-status]', error?.message || error)
      }
      finalizeCleanupIfReady()
    })
    stream.once('close', () => {
      sourceClosed = true
      finalizeCleanupIfReady()
    })
    res.once('close', () => {
      if (!res.writableEnded) stream.destroy()
    })
    stream.once('error', (error) => {
      if (res.headersSent) res.destroy(error)
      else next(error)
    })
    stream.pipe(res)
  } catch (error) {
    next(error)
  }
}

function toPublicJob(job) {
  return {
    id: job.id,
    status: job.status,
    progress: job.progress,
    stage: job.stage,
    message: job.message,
    speed: job.speed,
    eta: job.eta,
    quality: job.quality,
    mediaType: job.mediaType || 'video',
    fileName: job.status === 'completed' ? job.fileName : undefined,
    fileSize: job.status === 'completed' ? job.fileSize : undefined,
    audioVideoVerified: job.status === 'completed' ? job.audioVideoVerified : undefined,
    audioVerified: job.status === 'completed' ? job.audioVerified : undefined,
    downloadServed: Boolean(job.downloadServedAt),
    error: job.error,
    createdAt: job.createdAt,
    startedAt: job.startedAt,
    finishedAt: job.finishedAt,
  }
}

function createRateLimiter({ windowMs = 60_000, max = 60 } = {}) {
  const clients = new Map()
  const cleanupTimer = setInterval(() => {
    const now = Date.now()
    for (const [ip, state] of clients) if (now - state.startedAt >= windowMs) clients.delete(ip)
  }, windowMs).unref()

  const middleware = (req, res, next) => {
    const ip = req.ip || req.socket.remoteAddress || 'unknown'
    const now = Date.now()
    let state = clients.get(ip)
    if (!state || now - state.startedAt >= windowMs) {
      state = { startedAt: now, count: 0 }
      clients.set(ip, state)
    }
    state.count += 1
    res.setHeader('RateLimit-Limit', String(max))
    res.setHeader('RateLimit-Remaining', String(Math.max(0, max - state.count)))
    if (state.count > max) {
      res.setHeader('Retry-After', String(Math.ceil((windowMs - (now - state.startedAt)) / 1000)))
      return res.status(429).json({ error: { code: 'RATE_LIMITED', message: 'Terlalu banyak permintaan. Coba lagi sebentar.' } })
    }
    next()
  }

  middleware.close = () => clearInterval(cleanupTimer)
  return middleware
}

function keyMatches(candidate, expected) {
  if (!candidate || !expected) return false
  const left = Buffer.from(candidate)
  const right = Buffer.from(expected)
  return left.length === right.length && timingSafeEqual(left, right)
}

/** Create the API app. Dependency injection keeps the queue testable without live sites. */
export function createApp({
  scraper = doviaDl,
  choicesBuilder = getVideoChoices,
  audioChoicesBuilder = getAudioChoices,
  downloader = downloadMedia,
  audioDownloader = downloadAudioMedia,
  downloadDir = DEFAULT_DOWNLOAD_DIR,
  accessKey = configuredAccessKey(),
  maxConcurrentDownloads = envInt('MAX_CONCURRENT_DOWNLOADS', 1, 1, 3),
  maxQueueSize = envInt('MAX_QUEUE_SIZE', 8, 1, 30),
  maxConcurrentInspections = envInt('MAX_CONCURRENT_INSPECTIONS', 2, 1, 5),
  inspectTtlMs = envInt('INSPECT_TTL_MINUTES', 20, 1, 120) * 60_000,
  fileTtlMs = envInt('DOWNLOAD_TTL_MINUTES', 30, 5, 240) * 60_000,
  tempFileTtlMs = DEFAULT_TEMP_FILE_TTL_MS,
} = {}) {
  const app = express()
  const inspections = new Map()
  const jobs = new Map()
  const fileTokens = new Map()
  const queue = []
  let activeDownloads = 0
  let activeInspections = 0
  const apiLimiter = createRateLimiter({ max: 1200 })
  const inspectLimiter = createRateLimiter({ max: 8 })
  const downloadLimiter = createRateLimiter({ max: 12 })

  app.disable('x-powered-by')
  app.set('trust proxy', process.env.TRUST_PROXY === '1')
  app.use((req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff')
    res.setHeader('Referrer-Policy', 'no-referrer')
    res.setHeader('X-Frame-Options', 'DENY')
    res.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' https: data:; connect-src 'self'; font-src 'self'; object-src 'none'; base-uri 'self'; frame-ancestors 'none'")
    res.setHeader('Cache-Control', 'no-store')
    next()
  })
  app.use(express.json({ limit: '16kb', strict: true }))
  app.use('/api', apiLimiter)

  const requireKey = (req, res, next) => {
    if (!accessKey) return next()
    const bearer = req.get('authorization')?.match(/^Bearer\s+(.+)$/i)?.[1]
    const supplied = req.get('x-dovia-key') || req.get('x-downvideo-key') || bearer || ''
    if (!keyMatches(supplied, accessKey)) {
      return res.status(401).json({ error: { code: 'ACCESS_KEY_REQUIRED', message: 'Access key tidak ada atau salah.' } })
    }
    next()
  }

  app.get('/api/health', (req, res) => {
    res.json({
      ok: true,
      name: 'Dovia API',
      version: APP_VERSION,
      requiresAccessKey: Boolean(accessKey),
      queue: { waiting: queue.filter((job) => job.status === 'queued').length, running: activeDownloads },
    })
  })

  app.post('/api/inspect', requireKey, inspectLimiter, async (req, res, next) => {
    const inspectionController = new AbortController()
    const abortInspectionIfDisconnected = () => {
      if (!res.writableEnded && !inspectionController.signal.aborted) inspectionController.abort()
    }
    req.once('aborted', abortInspectionIfDisconnected)
    res.once('close', abortInspectionIfDisconnected)

    try {
      const { url, platform } = validateSupportedVideoUrl(req.body?.url)
      if (activeInspections >= maxConcurrentInspections) {
        return res.status(429).json({ error: { code: 'INSPECTION_BUSY', message: 'Pemeriksaan sedang penuh. Coba lagi sebentar.' } })
      }

      activeInspections += 1
      let result
      try {
        result = await scraper(url, {
          requestTimeoutMs: 60_000,
          retries: 1,
          signal: inspectionController.signal,
          logger: (entry) => {
            // Never log media URLs, request headers, or cookies.
            const level = ['error', 'warn'].includes(entry?.level) ? entry.level : 'info'
            console[level === 'error' ? 'error' : 'log'](`[Dovia:${level}] ${String(entry?.message || 'scraper event').slice(0, 180)}${entry?.code ? ` (${entry.code})` : ''}`)
          },
        })
      } finally {
        activeInspections -= 1
      }

      // The browser may have closed the connection while the inspection was running.
      if (inspectionController.signal.aborted || res.destroyed) return

      if (!result?.ok) {
        return res.status(422).json({
          error: {
            code: result?.code || 'INSPECTION_FAILED',
            message: result?.why || 'Tidak dapat membaca video dari URL tersebut.',
            retryable: Boolean(result?.retryable),
            fallbackCode: result?.fallbackCode || undefined,
          },
        })
      }

      const choices = choicesBuilder(result)
      if (!Array.isArray(choices) || choices.length === 0) {
        return res.status(422).json({ error: { code: 'NO_MP4_FORMATS', message: 'Tidak ada pilihan MP4 yang bisa digunakan untuk video ini.' } })
      }

      // Audio availability is derived and stored on the server. The browser
      // cannot turn an Instagram inspection into an audio download request.
      const audioChoices = ['youtube', 'tiktok'].includes(platform) && String(result.source || '').toLowerCase() === platform
        ? audioChoicesBuilder(result)
        : []
      const audioChoice = Array.isArray(audioChoices) ? audioChoices[0] || null : null

      const inspectId = randomUUID()
      inspections.set(inspectId, { result, choices, audioChoice, platform, createdAt: Date.now(), expiresAt: Date.now() + inspectTtlMs })
      return res.json({
        inspectId,
        platform,
        audioAvailable: Boolean(audioChoice),
        title: result.title || 'Tanpa judul',
        author: result.author || null,
        thumbnail: /^https?:\/\//i.test(result.thumbnail || '') ? result.thumbnail : null,
        duration: Number(result.duration) || null,
        formats: choices.map((media, index) => ({
          formatIndex: index + 1,
          quality: media.quality || 'source',
          extension: media.extension || 'mp4',
          width: media.width || null,
          height: media.height || null,
          fps: media.fps || null,
          size: media.size || null,
          formattedSize: media.formattedSize || null,
          videoCodec: media.vcodec || media.codecLabel || null,
          audioAvailable: Boolean(media.audioAvailable),
          audioWillBeMerged: !media.audioAvailable,
        })),
        expiresAt: new Date(Date.now() + inspectTtlMs).toISOString(),
      })
    } catch (error) {
      if (!inspectionController.signal.aborted && !res.destroyed) next(error)
    } finally {
      req.off('aborted', abortInspectionIfDisconnected)
      res.off('close', abortInspectionIfDisconnected)
    }
  })

  async function runDownload(job) {
    let generatedPath = ''
    try {
      job.status = 'running'
      job.stage = 'starting'
      job.message = 'Menyiapkan download...'
      job.startedAt = new Date().toISOString()
      const isAudio = job.mediaType === 'audio'
      const output = await (isAudio ? audioDownloader : downloader)(job.inspection.result, job.media, {
        outputDir: downloadDir,
        signal: job.abortController.signal,
        onProgress: (progress = {}) => {
          if (job.status !== 'running') return
          if (Number.isFinite(Number(progress.percent))) job.progress = Math.max(0, Math.min(100, Number(progress.percent)))
          if (progress.stage) job.stage = String(progress.stage).slice(0, 40)
          if (progress.message) job.message = String(progress.message).slice(0, 180)
          if (progress.speed) job.speed = String(progress.speed).slice(0, 40)
          if (progress.eta) job.eta = String(progress.eta).slice(0, 40)
        },
      })

      generatedPath = output?.path || ''
      if (job.abortController.signal.aborted) throw new ApiError('Download dibatalkan.', 409, 'ABORTED')
      const outputVerified = isAudio ? output?.audioVerified === true : output?.audioVideoVerified === true
      if (!output?.ok || !outputVerified) {
        throw new ApiError(isAudio ? 'Hasil download tidak lolos validasi audio.' : 'Hasil download tidak lolos validasi audio dan video.', 500, 'OUTPUT_VALIDATION_FAILED')
      }
      const filePath = resolve(output.path)
      const expectedPrefix = `${resolve(downloadDir)}${sep}`
      const expectedExtension = isAudio ? '.mp3' : '.mp4'
      if (!filePath.startsWith(expectedPrefix) || extname(filePath).toLowerCase() !== expectedExtension || !existsSync(filePath)) {
        throw new ApiError('File hasil tidak valid atau tidak tersedia.', 500, 'OUTPUT_FILE_INVALID')
      }

      job.status = 'completed'
      job.progress = 100
      job.stage = 'complete'
      job.message = isAudio ? 'Download audio selesai dan file MP3 telah diverifikasi.' : 'Download selesai dan audio/video telah diverifikasi.'
      job.filePath = filePath
      job.fileName = safeMediaFileName(output.fileName || filePath.split(/[\\/]/).pop(), isAudio ? 'mp3' : 'mp4')
      job.fileSize = output.formattedSize || null
      job.audioVideoVerified = isAudio ? false : true
      job.audioVerified = isAudio ? true : false
      job.finishedAt = new Date().toISOString()
      job.expiresAt = Date.now() + fileTtlMs
    } catch (error) {
      if (generatedPath) {
        const candidatePath = resolve(generatedPath)
        if (candidatePath.startsWith(`${resolve(downloadDir)}${sep}`)) await rm(candidatePath, { force: true }).catch(() => {})
      }
      const cancelled = job.abortController.signal.aborted || error?.code === 'ABORTED'
      job.status = cancelled ? 'cancelled' : 'failed'
      job.stage = cancelled ? 'cancelled' : 'failed'
      job.message = cancelled ? 'Download dibatalkan.' : 'Download gagal.'
      job.error = { code: error?.code || 'DOWNLOAD_FAILED', message: safeMessage(error) }
      job.finishedAt = new Date().toISOString()
      job.expiresAt = Date.now() + 10 * 60_000
    }
  }

  function scheduleDownloads() {
    while (activeDownloads < maxConcurrentDownloads && queue.length) {
      const job = queue.shift()
      if (!job || job.status !== 'queued') continue
      activeDownloads += 1
      runDownload(job).finally(() => {
        activeDownloads = Math.max(0, activeDownloads - 1)
        scheduleDownloads()
      })
    }
  }

  app.post('/api/download', requireKey, downloadLimiter, (req, res) => {
    const inspectId = String(req.body?.inspectId || '')
    const mediaType = req.body?.mediaType || 'video'
    const formatIndex = Number(req.body?.formatIndex)
    if (!inspectId || !['video', 'audio'].includes(mediaType) || (mediaType === 'video' && (!Number.isInteger(formatIndex) || formatIndex < 1))) {
      return res.status(400).json({ error: { code: 'INVALID_DOWNLOAD_REQUEST', message: 'inspectId dan pilihan download yang valid wajib diisi.' } })
    }

    const inspection = inspections.get(inspectId)
    if (!inspection || inspection.expiresAt <= Date.now()) {
      inspections.delete(inspectId)
      return res.status(410).json({ error: { code: 'INSPECTION_EXPIRED', message: 'Hasil pemeriksaan sudah kedaluwarsa. Periksa URL lagi.' } })
    }
    if (mediaType === 'audio' && (!['youtube', 'tiktok'].includes(inspection.platform) || !inspection.audioChoice)) {
      return res.status(400).json({ error: { code: 'AUDIO_UNAVAILABLE', message: 'Pilihan audio tidak tersedia untuk tautan ini.' } })
    }
    const media = mediaType === 'audio' ? inspection.audioChoice : inspection.choices[formatIndex - 1]
    if (!media) return res.status(400).json({ error: { code: 'FORMAT_NOT_FOUND', message: 'Pilihan resolusi tidak ditemukan.' } })

    const waitingCount = queue.filter((job) => job.status === 'queued').length
    if (waitingCount >= maxQueueSize) {
      return res.status(429).json({ error: { code: 'QUEUE_FULL', message: 'Antrean download penuh. Coba lagi nanti.' } })
    }

    const job = {
      id: randomUUID(),
      status: 'queued',
      progress: 0,
      stage: 'queued',
      message: 'Menunggu giliran download...',
      quality: media.quality || 'source',
      mediaType,
      inspection,
      media,
      abortController: new AbortController(),
      downloadServedAt: null,
      createdAt: new Date().toISOString(),
      expiresAt: null,
    }
    jobs.set(job.id, job)
    queue.push(job)
    scheduleDownloads()
    return res.status(202).json(toPublicJob(job))
  })

  app.get('/api/jobs/:jobId', requireKey, (req, res) => {
    const job = jobs.get(req.params.jobId)
    if (!job) return res.status(404).json({ error: { code: 'JOB_NOT_FOUND', message: 'Job tidak ditemukan atau sudah dibersihkan.' } })
    res.json(toPublicJob(job))
  })

  app.delete('/api/jobs/:jobId', requireKey, (req, res) => {
    const job = jobs.get(req.params.jobId)
    if (!job) return res.status(404).json({ error: { code: 'JOB_NOT_FOUND', message: 'Job tidak ditemukan.' } })
    if (['completed', 'failed', 'cancelled'].includes(job.status)) return res.status(409).json({ error: { code: 'JOB_ALREADY_FINISHED', message: 'Job sudah selesai.' } })
    if (job.status === 'queued') {
      job.status = 'cancelled'
      job.stage = 'cancelled'
      job.message = 'Download dibatalkan sebelum dimulai.'
      job.finishedAt = new Date().toISOString()
      job.expiresAt = Date.now() + 10 * 60_000
      const queueIndex = queue.indexOf(job)
      if (queueIndex >= 0) queue.splice(queueIndex, 1)
    } else {
      job.abortController.abort()
      job.message = 'Permintaan pembatalan dikirim...'
    }
    res.json(toPublicJob(job))
  })

  // Issue a short-lived, single-use URL so browsers can stream large files without
  // exposing the server access key in a query string or buffering the whole file.
  app.post('/api/jobs/:jobId/file-token', requireKey, (req, res) => {
    const job = jobs.get(req.params.jobId)
    if (!job || job.status !== 'completed' || !job.filePath || !existsSync(job.filePath)) {
      return res.status(404).json({ error: { code: 'FILE_NOT_READY', message: 'File belum siap atau sudah kedaluwarsa.' } })
    }
    const token = randomUUID()
    const expiresAt = Date.now() + 90_000
    fileTokens.set(token, { jobId: job.id, expiresAt })
    return res.json({ url: `/download/${token}`, expiresAt: new Date(expiresAt).toISOString() })
  })

  app.get('/download/:token', (req, res, next) => {
    const tokenEntry = fileTokens.get(req.params.token)
    if (!tokenEntry || tokenEntry.expiresAt <= Date.now()) {
      fileTokens.delete(req.params.token)
      return res.status(404).json({ error: { code: 'FILE_TOKEN_INVALID', message: 'Link download tidak valid atau sudah kedaluwarsa. Buat link baru.' } })
    }
    // Consume before streaming: the capability link can only be used once.
    fileTokens.delete(req.params.token)
    const job = jobs.get(tokenEntry.jobId)
    if (!job || job.status !== 'completed' || !job.filePath || !existsSync(job.filePath)) {
      return res.status(410).json({ error: { code: 'FILE_EXPIRED', message: 'File sudah tidak tersedia. Silakan download ulang.' } })
    }

    const extension = job.mediaType === 'audio' ? 'mp3' : 'mp4'
    streamAttachmentDownload(res, job.filePath, job.fileName, extension, () => {
      // The HTTP response has been completely written by the server.
      job.downloadServedAt = new Date().toISOString()
    }, async () => {
      const deliveredPath = job.filePath
      if (!deliveredPath) return

      // Wait until the source stream closes before removing the temporary media file.
      // This also avoids Windows file-lock errors while the stream is open.
      await rm(deliveredPath, { force: true })
      job.filePath = null
    }, next)
  })

  // Serve the responsive web interface from the same origin as the API.
  app.use(express.static(PUBLIC_DIR, { index: 'index.html', dotfiles: 'deny', fallthrough: true, maxAge: 0 }))

  app.use((req, res) => {
    res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Endpoint tidak ditemukan.' } })
  })

  app.use((error, req, res, next) => {
    if (res.headersSent) return next(error)
    const status = Number(error?.status) || (error?.type === 'entity.too.large' ? 413 : 500)
    const code = error?.code || (error?.type === 'entity.too.large' ? 'BODY_TOO_LARGE' : 'INTERNAL_ERROR')
    const message = status >= 500 ? 'Terjadi kesalahan internal pada API.' : safeMessage(error)
    if (status >= 500) console.error('[Dovia:API]', error?.stack || error)
    res.status(status).json({ error: { code, message } })
  })

  let temporaryCleanupInFlight = null
  const runTemporaryCleanup = () => {
    if (temporaryCleanupInFlight) return temporaryCleanupInFlight
    temporaryCleanupInFlight = cleanupStaleTemporaryFiles(downloadDir, { maxAgeMs: tempFileTtlMs })
      .then((report) => {
        if (report.removed > 0) {
          console.info(`[Dovia:temp-cleanup] Menghapus ${report.removed} file sementara kedaluwarsa.`)
        }
        if (report.failed > 0) {
          console.warn(`[Dovia:temp-cleanup] ${report.failed} file sementara tidak dapat dihapus.`)
        }
        return report
      })
      .catch((error) => {
        console.warn('[Dovia:temp-cleanup] Pembersihan file sementara gagal:', error?.message || error)
        return null
      })
      .finally(() => {
        temporaryCleanupInFlight = null
      })
    return temporaryCleanupInFlight
  }

  // Run once at startup to recover files left behind by a previous crash,
  // then repeat hourly. The matcher only targets Dovia's unique temp names.
  const temporaryCleanupReady = runTemporaryCleanup()
  const temporaryCleanupTimer = setInterval(() => { void runTemporaryCleanup() }, TEMP_FILE_CLEANUP_INTERVAL_MS).unref()

  const cleanupTimer = setInterval(async () => {
    const now = Date.now()
    for (const [id, inspection] of inspections) if (inspection.expiresAt <= now) inspections.delete(id)
    for (const [token, entry] of fileTokens) if (entry.expiresAt <= now) fileTokens.delete(token)
    for (const [id, job] of jobs) {
      if (job.expiresAt && job.expiresAt <= now) {
        if (job.filePath) await rm(job.filePath, { force: true }).catch(() => {})
        jobs.delete(id)
      }
    }
  }, 60_000).unref()

  app.locals.ready = temporaryCleanupReady
  app.locals.cleanupTemporaryFiles = runTemporaryCleanup
  app.locals.close = () => {
    clearInterval(cleanupTimer)
    clearInterval(temporaryCleanupTimer)
    apiLimiter.close()
    inspectLimiter.close()
    downloadLimiter.close()
    for (const job of jobs.values()) if (job.status === 'running') job.abortController.abort()
  }
  app.locals.state = { inspections, jobs, queue, fileTokens }
  app.locals.config = { maxConcurrentDownloads, maxQueueSize, maxConcurrentInspections }
  return app
}

export async function startServer() {
  const host = process.env.HOST || '127.0.0.1'
  const port = envInt('PORT', 3000, 1, 65535)
  const accessKey = configuredAccessKey()
  const remoteBind = !isLoopbackHost(host)

  if (remoteBind && !accessKey) {
    console.error('Keamanan: HOST bukan loopback. Atur DOVIA_ACCESS_KEY sebelum membuka API ke jaringan.')
    process.exitCode = 1
    return null
  }
  if (process.env.NODE_ENV === 'production' && !accessKey) {
    console.error('Keamanan: DOVIA_ACCESS_KEY wajib diatur ketika NODE_ENV=production.')
    process.exitCode = 1
    return null
  }
  if (accessKey && accessKey.length < 24) {
    console.error('Keamanan: DOVIA_ACCESS_KEY minimal 24 karakter.')
    process.exitCode = 1
    return null
  }

  try {
    await mkdir(DEFAULT_DOWNLOAD_DIR, { recursive: true })
  } catch (error) {
    console.error('Gagal menyiapkan folder downloads:', error.message)
    process.exitCode = 1
    return null
  }

  const app = createApp({ accessKey })
  await app.locals.ready
  const server = app.listen(port, host, () => {
    console.log(`Dovia Web v${APP_VERSION} berjalan di http://${host}:${port}`)
    console.log(`Mode akses: ${accessKey ? 'Access key aktif' : 'Lokal tanpa access key'}`)
    console.log('Website: GET / | API: GET /api/health | POST /api/inspect | POST /api/download | GET/DELETE /api/jobs/:id')
    console.log('Mesin downloader: aio.js')
  })
  const shutdown = () => {
    console.log('\nMenutup Dovia API...')
    app.locals.close()
    server.close(() => process.exit(0))
    setTimeout(() => process.exit(1), 10_000).unref()
  }
  process.once('SIGINT', shutdown)
  process.once('SIGTERM', shutdown)
  return server
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  startServer().catch((error) => {
    console.error('Dovia API gagal dijalankan:', error?.message || error)
    process.exitCode = 1
  })
}
