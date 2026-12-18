/**
 * Name : Dovia Media Engine
 * Owner : Zane
 * SL : https://whatsapp.com/channel/0029VbBe2Xt1t90gnNzfxc1F
 * Base Web : https://downvideo.me/en/
 * Type : Scraper
 * Function : all in one video downloader
 * Note : yt-dlp-first for YouTube, TikTok, and Instagram; legacy external fallback retained.
 */
import { setTimeout as sleep } from 'node:timers/promises'
import { spawn } from 'node:child_process'
import { constants as fsConstants, createWriteStream } from 'node:fs'
import { copyFile, link, mkdir, rm, writeFile } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { dirname, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { createInterface } from 'node:readline/promises'
import { cleanupDownloadArtifacts } from './temp-cleanup.js'
import { stdin, stdout } from 'node:process'
import { Readable, Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
export const BASE_URL = 'https://downvideo.me'
export const FORMATS = Object.freeze(['downvideo', 'youtube', 'tiktok', 'instagram'])
const MODULE_DIR = dirname(fileURLToPath(import.meta.url))
const UA = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Safari/537.36'
const PHONE_UA = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Mobile/15E148 Safari/604.1'
const BOT = /just a moment|cf-chl|verify you are human|checking your browser|bot detected|access denied/i
const RETRY = new Set([408, 425, 429, 502, 503, 504])
const YT_CLIENTS = [
  ['ANDROID', '3', '20.10.38', 'com.google.android.youtube/20.10.38 (Linux; U; Android 14) gzip', { androidSdkVersion: 35, osName: 'Android', osVersion: '14' }],
  ['IOS', '5', '20.10.4', 'com.google.ios.youtube/20.10.4 (iPhone16,2; U; CPU iOS 18_3_3 like Mac OS X)', { deviceMake: 'Apple', deviceModel: 'iPhone16,2' }],
]
export class DoviaScraperError extends Error {
  constructor(message, { code = 'SCRAPER_ERROR', status, cause, retryable = false } = {}) {
    super(message, { cause })
    this.name = 'DoviaScraperError'
    this.code = code
    this.status = status
    this.retryable = retryable
  }
}
const text = (v) => typeof v === 'string' && v.trim() ? v.trim() : ''
const int = (v, fallback, min, max) => Math.max(min, Math.min(max, Math.round(Number(v ?? fallback) || fallback)))
const wait = (ms, signal) => sleep(ms, undefined, { signal }).catch((cause) => { throw new DoviaScraperError('Proses dibatalkan', { code: 'ABORTED', cause }) })
const bytes = (n) => {
  if (!n) return ''
  const i = Math.min(Math.floor(Math.log(n) / Math.log(1024)), 3)
  return `${(n / 1024 ** i).toFixed(i ? 2 : 0)} ${['B', 'KB', 'MB', 'GB'][i]}`
}
function log(client, level, message, meta = {}) {
  if (!client.logger) return
  try { client.logger({ level, message, timestamp: new Date().toISOString(), ...meta }) } catch { return }
}
function urlOf(value) {
  try {
    const url = new URL(String(value))
    if (!['http:', 'https:'].includes(url.protocol)) throw new Error('protocol')
    return url
  } catch (cause) { throw new DoviaScraperError('URL tidak valid', { code: 'INVALID_INPUT', cause }) }
}
function jar() {
  const store = new Map()
  return {
    save: (response, source) => {
      const host = new URL(response.url || source).hostname
      for (const raw of response.headers.getSetCookie?.() || []) {
        const pair = raw.split(';')[0], split = pair.indexOf('=')
        if (split < 1) continue
        const domain = raw.match(/(?:^|;\s*)domain=([^;]+)/i)?.[1]?.toLowerCase() || host
        store.set(pair.slice(0, split), { value: pair.slice(split + 1), domain })
      }
    },
    header: (value) => {
      const host = new URL(value).hostname
      return [...store].filter(([, c]) => host === c.domain || host.endsWith(c.domain)).map(([k, c]) => `${k}=${c.value}`).join('; ')
    },
    value: (name) => store.get(name)?.value || '',
  }
}
function client(options = {}, baseUrl, userAgent = UA) {
  const targetBaseUrl = baseUrl || options.baseUrl || BASE_URL
  return {
    baseUrl: String(targetBaseUrl).replace(/\/+$/, ''), userAgent: String(options.userAgent || userAgent), jar: jar(),
    timeout: int(options.requestTimeoutMs, 60_000, 1000, 300_000), retries: int(options.retries, 2, 0, 5),
    signal: options.signal, logger: typeof options.logger === 'function' ? options.logger : null,
  }
}
function headers(c, { text = false, page = false, cookies = true, extra = {} } = {}) {
  const cookie = cookies ? c.jar.header(c.baseUrl) : ''
  return {
    Accept: text ? 'text/html,application/xhtml+xml' : 'application/json, text/plain, */*',
    'Accept-Language': 'en-US,en;q=0.9', Referer: `${c.baseUrl}/`, 'User-Agent': c.userAgent,
    'Cache-Control': 'no-cache', Pragma: 'no-cache', ...(page ? {} : { Origin: c.baseUrl }),
    'Sec-Fetch-Dest': page ? 'document' : 'empty', 'Sec-Fetch-Mode': page ? 'navigate' : 'cors', 'Sec-Fetch-Site': page ? 'none' : 'same-origin',
    ...(cookie ? { Cookie: cookie } : {}), ...extra,
  }
}
function clientRequestSignal(c) {
  const timeoutSignal = AbortSignal.timeout(c.timeout)
  return {
    signal: c.signal ? AbortSignal.any([c.signal, timeoutSignal]) : timeoutSignal,
    timeoutSignal,
  }
}
async function fetchWithClientTimeout(c, value, init, label) {
  const { signal, timeoutSignal } = clientRequestSignal(c)
  try {
    return await fetch(value, { ...init, signal })
  } catch (cause) {
    if (c.signal?.aborted) {
      throw new DoviaScraperError(`${label} dibatalkan`, { code: 'ABORTED', cause })
    }
    if (timeoutSignal.aborted || cause?.name === 'TimeoutError') {
      throw new DoviaScraperError(`${label}: waktu permintaan habis`, { code: 'REQUEST_TIMEOUT', cause, retryable: true })
    }
    throw new DoviaScraperError(`${label}: ${cause?.message || 'koneksi gagal'}`, { code: 'NETWORK_ERROR', cause, retryable: true })
  }
}
async function request(c, value, label, { json = true, page = false, cookies = true, method = 'GET', body, extra = {} } = {}) {
  const url = urlOf(value)
  for (let attempt = 0; attempt <= c.retries; attempt += 1) {
    const timeout = AbortSignal.timeout(c.timeout)
    try {
      const response = await fetch(url, { method, body, redirect: 'follow', headers: headers(c, { text: !json, page, cookies, extra }), signal: c.signal ? AbortSignal.any([c.signal, timeout]) : timeout })
      c.jar.save(response, url)
      const content = await response.text()
      if (BOT.test(content.slice(0, 20_000))) throw new DoviaScraperError('Proteksi browser terdeteksi', { code: 'BOT_CHALLENGE', status: response.status })
      if (!response.ok) {
        const error = new DoviaScraperError(`${label}: HTTP ${response.status} ${content.replace(/\s+/g, ' ').slice(0, 160)}`, { code: `HTTP_${response.status}`, status: response.status, retryable: RETRY.has(response.status) })
        error.retryAfter = Number(response.headers.get('retry-after')) || 0
        throw error
      }
      if (!json) return content
      try { return JSON.parse(content) } catch (cause) { throw new DoviaScraperError(`${label}: JSON tidak valid`, { code: 'INVALID_JSON', cause }) }
    } catch (cause) {
      if (c.signal?.aborted) throw new DoviaScraperError(`${label} dibatalkan`, { code: 'ABORTED', cause })
      const error = cause instanceof DoviaScraperError ? cause : new DoviaScraperError(`${label}: ${cause.message}`, { code: cause.name === 'TimeoutError' ? 'REQUEST_TIMEOUT' : 'NETWORK_ERROR', cause, retryable: true })
      if (!error.retryable || attempt === c.retries) throw error
      log(c, 'warn', 'retry', { label, code: error.code, attempt: attempt + 1 })
      await wait(error.retryAfter ? Math.min(error.retryAfter * 1000, 5000) : 1000 * 2 ** attempt, c.signal)
    }
  }
}
async function expand(value, c) {
  const url = urlOf(value), host = url.hostname
  const short = ['vt.tiktok.com', 'vm.tiktok.com', 'instagr.am'].includes(host) || (host === 'www.tiktok.com' && url.pathname.startsWith('/t/'))
  if (!short) return url.toString()
  const response = await fetchWithClientTimeout(c, url, {
    redirect: 'follow',
    headers: { Accept: 'text/html', 'User-Agent': PHONE_UA },
  }, 'Pemeriksaan short link')
  c.jar.save(response, url)
  await response.body?.cancel()
  if (!response.ok) throw new DoviaScraperError(`Short link HTTP ${response.status}`, { code: `HTTP_${response.status}` })
  return response.url || url.toString()
}
async function probe(media, c, referer) {
  const url = urlOf(media.url), cookie = c.jar.header(url)
  const response = await fetchWithClientTimeout(c, url, {
    redirect: 'follow',
    headers: { ...(media.requestHeaders || {}), Accept: '*/*', Range: 'bytes=0-0', Referer: referer, 'User-Agent': c.userAgent, ...(cookie ? { Cookie: cookie } : {}) },
  }, 'Verifikasi media')
  c.jar.save(response, url)
  const type = (response.headers.get('content-type') || '').toLowerCase(), size = Number(response.headers.get('content-range')?.match(/\/(\d+)$/)?.[1]) || media.size || 0
  await response.body?.cancel()
  if (!response.ok || (!type.includes('video') && !type.includes('audio') && response.status !== 206)) throw new DoviaScraperError(`Media HTTP ${response.status}`, { code: 'MEDIA_FORBIDDEN', status: response.status })
  const requestHeaders = { Referer: referer, 'User-Agent': c.userAgent, ...(cookie ? { Cookie: cookie } : {}) }
  return { ...media, size, formattedSize: media.formattedSize || bytes(size), contentType: type, verified: true, requestHeaders }
}
async function legacyFallbackData(value, c) {
  const url = new URL('/wp-json/aio-dl/api', `${c.baseUrl}/`)
  url.searchParams.set('url', value)
  try { return await request(c, url, 'External fallback API') } catch (error) {
    // Token flow is useful for endpoint/response compatibility issues, not for server 5xx failures.
    if (!['HTTP_401', 'HTTP_403', 'HTTP_404', 'HTTP_405', 'INVALID_JSON'].includes(error.code)) throw error
    const html = await request(c, `${c.baseUrl}/en/`, 'External fallback token', { json: false, page: true })
    const token = html.match(/id="token"[^>]*value="([a-f0-9]{64})"/i)?.[1]
    if (!token) throw new DoviaScraperError('Token DownVideo tidak ditemukan', { code: 'TOKEN_MISSING' })
    const body = new URLSearchParams({ url: value, token })
    return request(c, new URL('/wp-json/aio-dl/video-data', `${c.baseUrl}/`), 'External fallback token', { method: 'POST', body, extra: { 'Content-Type': 'application/x-www-form-urlencoded' } })
  }
}
async function tiktokDataLegacy(value, options) {
  const c = client(options, 'https://www.tiktok.com', PHONE_UA), pageUrl = urlOf(value)
  pageUrl.search = ''
  let item = null, verified = [], lastProbeError = null
  for (let attempt = 0; attempt < Math.min(c.retries + 3, 6) && !item?.video; attempt += 1) {
    pageUrl.searchParams.set('lang', 'en'); pageUrl.searchParams.set('_region', 'US'); pageUrl.searchParams.set('_ts', Date.now())
    const html = await request(c, pageUrl, 'TikTok', { json: false, page: true, cookies: false })
    const raw = html.match(/<script[^>]+id=["']api-data["'][^>]*>([\s\S]*?)<\/script>/)?.[1]
    try { item = raw ? JSON.parse(raw)?.videoDetail?.itemInfo?.itemStruct : null } catch { item = null }
    if (item) {
      // TikTok downloadAddr is commonly the watermarked rendition. Keep only playback URLs here.
      const versions = [...(item.video.bitrateInfo || []).map((v) => [v.PlayAddr?.Url, v.gear_name || 'playback']), [item.video.playAddr, 'playback']]
      const unique = [...new Map(versions.filter(([u]) => u).map((v) => [v[0], v])).values()]
      verified = []
      for (const [mediaUrl, quality] of unique) { try { verified.push(await probe({ url: mediaUrl, quality, size: 0, formattedSize: '' }, c, 'https://www.tiktok.com/')) } catch (error) { if (c.signal?.aborted || error?.code === 'ABORTED') throw error; if (['REQUEST_TIMEOUT', 'NETWORK_ERROR'].includes(error?.code)) lastProbeError = error; continue } }
    }
    if (attempt + 1 < Math.min(c.retries + 3, 6)) await wait(300 + attempt * 200, c.signal)
  }
  if (!verified.length) { if (lastProbeError) throw lastProbeError; throw new DoviaScraperError('Media TikTok tidak tersedia', { code: 'TIKTOK_MEDIA_UNAVAILABLE' }) }
  return { title: text(item.desc) || 'TikTok', author: text(item.author?.uniqueId), thumbnail: text(item.video.cover), duration: Number(item.video.duration) || null, source: 'tiktok', sid: null, medias: verified.map((m) => ({ ...m, extension: 'mp4', videoAvailable: true, audioAvailable: true })) }
}
async function instagramDataLegacy(value, options) {
  const c = client(options, 'https://www.instagram.com'), code = urlOf(value).pathname.match(/\/(?:p|reel|reels|tv)\/([^/?]+)/i)?.[1]
  if (!code) throw new DoviaScraperError('Shortcode Instagram tidak ditemukan', { code: 'INVALID_INPUT' })
  let item = null, lastProbeError = null
  for (let attempt = 0; attempt < Math.min(c.retries + 2, 5) && !item; attempt += 1) {
    await request(c, `${c.baseUrl}/`, 'Instagram CSRF', { json: false, page: true, cookies: false })
    const csrf = c.jar.value('csrftoken')
    const body = new URLSearchParams({ variables: JSON.stringify({ shortcode: code, __relay_internal__pv__PolarisAIGMMediaWebLabelEnabledrelayprovider: false }), doc_id: '27128499623469141', server_timestamps: 'true' })
    const data = await request(c, `${c.baseUrl}/graphql/query`, 'Instagram GraphQL', { method: 'POST', body, extra: { 'Content-Type': 'application/x-www-form-urlencoded', 'X-IG-App-ID': '936619743392459', 'X-CSRFToken': csrf, Referer: `${c.baseUrl}/p/${code}/` } })
    item = data?.data?.xdt_api__v1__media__shortcode__web_info?.items?.[0] || null
    if (!item) await wait(350 + attempt * 250, c.signal)
  }
  if (!item) throw new DoviaScraperError('Media Instagram tidak publik', { code: 'INSTAGRAM_DATA_MISSING' })
  const unique = [...new Map((item.video_versions || []).filter((v) => v.url).map((v) => [v.url, { url: v.url, quality: `${v.width || ''}x${v.height || ''}`, size: 0, formattedSize: '' }])).values()]
  const verified = []
  for (const media of unique) { try { verified.push(await probe(media, c, 'https://www.instagram.com/')) } catch (error) { if (c.signal?.aborted || error?.code === 'ABORTED') throw error; if (['REQUEST_TIMEOUT', 'NETWORK_ERROR'].includes(error?.code)) lastProbeError = error; continue } }
  if (!verified.length) { if (lastProbeError) throw lastProbeError; throw new DoviaScraperError('Media Instagram tidak valid', { code: 'INSTAGRAM_MEDIA_UNAVAILABLE' }) }
  return { title: text(item.caption?.text) || `Instagram ${code}`, author: text(item.user?.username), thumbnail: text(item.image_versions2?.candidates?.[0]?.url), duration: Number(item.video_duration) || null, source: 'instagram', sid: null, medias: verified.map((m) => ({ ...m, extension: 'mp4', videoAvailable: true, audioAvailable: true })) }
}
function youtubeFormat(f) {
  const mime = text(f.mimeType), audioCodec = /mp4a|opus|vorbis/i.test(mime), size = Number(f.contentLength) || 0
  return { url: text(f.url), quality: text(f.qualityLabel) || text(f.audioQuality) || 'source', extension: mime.includes('audio/mp4') ? 'm4a' : mime.includes('webm') ? 'webm' : 'mp4', size, formattedSize: bytes(size), bitrate: Number(f.averageBitrate || f.bitrate) || 0, videoAvailable: f.hasVideo !== false && !mime.startsWith('audio/'), audioAvailable: f.hasAudio !== false && (!mime.startsWith('video/') || audioCodec) }
}


function ytDlpCandidates(options = {}) {
  const configured = text(options.ytDlpPath || process.env.YT_DLP_PATH)
  const executable = process.platform === 'win32' ? 'yt-dlp.exe' : 'yt-dlp'
  return [...new Set([
    configured,
    resolve(MODULE_DIR, executable),
    resolve(process.cwd(), executable),
    executable,
  ].filter(Boolean))]
}

function ytDlpCookieArgs(options = {}) {
  // Optional: set YTDLP_COOKIES_FROM_BROWSER=chrome|edge|firefox when a site
  // requires the user's own logged-in browser session. Never enabled by default.
  const browser = text(options.cookiesFromBrowser || process.env.YTDLP_COOKIES_FROM_BROWSER || process.env.YT_DLP_COOKIES_FROM_BROWSER)
  return browser ? ['--cookies-from-browser', browser] : []
}

function runYtDlpCommand(command, videoUrl, options = {}) {
  const timeoutMs = int(options.ytDlpTimeoutMs, 90_000, 5_000, 300_000)
  const maxOutputBytes = int(options.ytDlpMaxOutputBytes, 16 * 1024 * 1024, 1024 * 1024, 64 * 1024 * 1024)
  const args = [
    '--ignore-config',
    '--dump-single-json',
    '--no-playlist',
    '--no-progress',
    '--no-warnings',
    '--js-runtimes', 'node',
    '--remote-components', 'ejs:npm',
    ...ytDlpCookieArgs(options),
    '--', videoUrl,
  ]

  return new Promise((resolvePromise, rejectPromise) => {
    let stdout = ''
    let stderr = ''
    let outputTooLarge = false
    let timedOut = false
    let settled = false
    let timer

    const finishError = (error) => {
      if (settled) return
      settled = true
      if (timer) clearTimeout(timer)
      options.signal?.removeEventListener('abort', onAbort)
      rejectPromise(error)
    }
    const onAbort = () => {
      child.kill()
      finishError(new DoviaScraperError('Proses yt-dlp dibatalkan.', { code: 'ABORTED' }))
    }

    let child
    try {
      child = spawn(command, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
    } catch (cause) {
      finishError(new DoviaScraperError(`Tidak dapat menjalankan yt-dlp: ${cause.message}`, { code: 'YTDLP_NOT_FOUND', cause }))
      return
    }

    // Attach the spawn-error handler before a pre-aborted signal can kill the child.
    child.on('error', (cause) => {
      const code = cause.code === 'ENOENT' ? 'YTDLP_NOT_FOUND' : 'YTDLP_SPAWN_FAILED'
      finishError(new DoviaScraperError(`Tidak dapat menjalankan yt-dlp (${command}): ${cause.message}`, { code, cause }))
    })

    if (options.signal?.aborted) {
      onAbort()
      return
    }
    options.signal?.addEventListener('abort', onAbort, { once: true })

    timer = setTimeout(() => {
      timedOut = true
      child.kill()
    }, timeoutMs)
    timer.unref?.()

    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')
    child.stdout.on('data', (chunk) => {
      stdout += chunk
      if (Buffer.byteLength(stdout, 'utf8') > maxOutputBytes) {
        outputTooLarge = true
        child.kill()
      }
    })
    child.stderr.on('data', (chunk) => {
      // Keep diagnostic output bounded so an unexpected response cannot consume memory.
      if (Buffer.byteLength(stderr, 'utf8') < 128 * 1024) stderr += chunk
    })

    child.on('close', (exitCode) => {
      if (settled) return
      if (timer) clearTimeout(timer)
      options.signal?.removeEventListener('abort', onAbort)
      settled = true

      if (timedOut) {
        rejectPromise(new DoviaScraperError(`yt-dlp melewati batas waktu ${timeoutMs} ms.`, { code: 'YTDLP_TIMEOUT', retryable: true }))
        return
      }
      if (outputTooLarge) {
        rejectPromise(new DoviaScraperError('Output yt-dlp terlalu besar; hentikan proses untuk mencegah penggunaan memori berlebihan.', { code: 'YTDLP_OUTPUT_TOO_LARGE' }))
        return
      }
      if (exitCode !== 0) {
        const detail = stderr.replace(/\s+/g, ' ').trim().slice(-900)
        let code = 'YTDLP_FAILED'
        const host = (() => { try { return new URL(videoUrl).hostname.toLowerCase() } catch { return '' } })()
        if (/sign in|login required|private video|members.only|rate.?limit|requested content is not available/i.test(detail)) {
          code = /instagram\.com$/.test(host) ? 'INSTAGRAM_LOGIN_REQUIRED' : /tiktok\.com$/.test(host) ? 'TIKTOK_LOGIN_REQUIRED' : 'YOUTUBE_LOGIN_REQUIRED'
        } else if (/javascript runtime|js runtime|ejs/i.test(detail)) code = 'YTDLP_JS_RUNTIME_ERROR'
        else if (/video unavailable|this video is unavailable/i.test(detail)) code = 'YOUTUBE_UNAVAILABLE'
        else if (/http error 403|403 forbidden|po.?token/i.test(detail)) code = /instagram\.com$/.test(host) ? 'INSTAGRAM_ACCESS_BLOCKED' : /tiktok\.com$/.test(host) ? 'TIKTOK_ACCESS_BLOCKED' : 'YOUTUBE_ACCESS_BLOCKED'
        rejectPromise(new DoviaScraperError(`yt-dlp gagal (exit ${exitCode}): ${detail || 'tidak ada detail dari yt-dlp'}`, { code, retryable: false }))
        return
      }

      try {
        resolvePromise(JSON.parse(stdout.trim()))
      } catch (cause) {
        rejectPromise(new DoviaScraperError(`Output JSON yt-dlp tidak valid: ${cause.message}`, { code: 'YTDLP_INVALID_JSON', cause }))
      }
    })
  })
}

function runYtDlpDownload(command, videoUrl, formatSelector, destination, extension, options = {}) {
  const timeoutMs = int(options.ytDlpDownloadTimeoutMs, 3_600_000, 10_000, 14_400_000)
  const args = [
    '--ignore-config',
    '--no-playlist',
    '--newline',
    '--no-colors',
    '--no-warnings',
    '--js-runtimes', 'node',
    '--remote-components', 'ejs:npm',
    ...ytDlpCookieArgs(options),
  ]
  if (options.extractAudio === true) {
    args.push('--extract-audio', '--audio-format', 'mp3', '--audio-quality', '192K', '--no-keep-video')
  }
  args.push('--format', formatSelector, '--output', destination)
  const ffmpegLocation = text(options.ffmpegPath || process.env.FFMPEG_PATH)
  if (ffmpegLocation) args.push('--ffmpeg-location', ffmpegLocation)
  if (extension && ['mp4', 'webm', 'mkv'].includes(extension)) {
    args.push('--merge-output-format', extension)
  }
  args.push('--', videoUrl)

  return new Promise((resolvePromise, rejectPromise) => {
    let stderr = ''
    let pending = ''
    let settled = false
    let timedOut = false
    let timer
    let child

    const cleanup = () => {
      if (timer) clearTimeout(timer)
      options.signal?.removeEventListener('abort', onAbort)
    }
    const fail = (error) => {
      if (settled) return
      settled = true
      cleanup()
      rejectPromise(error)
    }
    const onAbort = () => {
      child?.kill()
      fail(new DoviaScraperError('Download dibatalkan.', { code: 'ABORTED' }))
    }

    try {
      child = spawn(command, args, { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] })
    } catch (cause) {
      fail(new DoviaScraperError(`Tidak dapat menjalankan yt-dlp (${command}): ${cause.message}`, { code: 'YTDLP_NOT_FOUND', cause }))
      return
    }
    // Attach the spawn-error handler before a pre-aborted signal can kill the child.
    child.on('error', (cause) => {
      const code = cause.code === 'ENOENT' ? 'YTDLP_NOT_FOUND' : 'YTDLP_SPAWN_FAILED'
      fail(new DoviaScraperError(`Tidak dapat menjalankan yt-dlp (${command}): ${cause.message}`, { code, cause }))
    })

    if (options.signal?.aborted) {
      onAbort()
      return
    }
    options.signal?.addEventListener('abort', onAbort, { once: true })
    timer = setTimeout(() => {
      timedOut = true
      child.kill()
    }, timeoutMs)
    timer.unref?.()

    child.stderr.setEncoding('utf8')
    child.stderr.on('data', (chunk) => {
      stderr += chunk
      if (stderr.length > 64 * 1024) stderr = stderr.slice(-64 * 1024)
      pending += chunk
      const lines = pending.split(/\r?\n/)
      pending = lines.pop() || ''
      for (const line of lines) {
        const match = line.match(/\[download\]\s+(\d+(?:\.\d+)?)%/i)
        if (match) {
          const speed = line.match(/\bat\s+([^\s]+)/i)?.[1] || ''
          const eta = line.match(/\bETA\s+([^\s]+)/i)?.[1] || ''
          options.onProgress?.({ percent: Number(match[1]), speed, eta, stage: 'download' })
        } else if (/\[Merger\]|\[Fixup|\[VideoRemuxer\]/i.test(line)) {
          options.onProgress?.({ stage: 'merge', message: line.trim() })
        }
      }
    })
    child.on('close', (exitCode) => {
      if (settled) return
      settled = true
      cleanup()
      if (timedOut) {
        rejectPromise(new DoviaScraperError(`yt-dlp melewati batas waktu ${timeoutMs} ms.`, { code: 'YTDLP_TIMEOUT', retryable: true }))
      } else if (exitCode !== 0) {
        const detail = stderr.replace(/\s+/g, ' ').trim().slice(-1400) || 'tidak ada detail dari yt-dlp'
        let code = 'YTDLP_DOWNLOAD_FAILED'
        const host = (() => { try { return new URL(videoUrl).hostname.toLowerCase() } catch { return '' } })()
        if (/http error 403|403 forbidden|server returned 403/i.test(detail)) code = /instagram\.com$/.test(host) ? 'INSTAGRAM_ACCESS_BLOCKED' : /tiktok\.com$/.test(host) ? 'TIKTOK_ACCESS_BLOCKED' : 'YOUTUBE_ACCESS_BLOCKED'
        else if (/requested format is not available|format is not available/i.test(detail)) code = 'YTDLP_FORMAT_UNAVAILABLE'
        else if (/ffmpeg.*not found|unable to run ffmpeg/i.test(detail)) code = 'FFMPEG_NOT_FOUND'
        else if (/sign in|login required|private video|members.only|rate.?limit|requested content is not available/i.test(detail)) code = /instagram\.com$/.test(host) ? 'INSTAGRAM_LOGIN_REQUIRED' : /tiktok\.com$/.test(host) ? 'TIKTOK_LOGIN_REQUIRED' : 'YOUTUBE_LOGIN_REQUIRED'
        rejectPromise(new DoviaScraperError(`yt-dlp gagal mengunduh format ${formatSelector} (exit ${exitCode}): ${detail}`, { code, retryable: false }))
      } else {
        options.onProgress?.({ percent: 100, stage: 'complete' })
        resolvePromise({ stderr: stderr.trim(), formatSelector })
      }
    })
  })
}

async function downloadWithYtDlp(video, result, destination, extension, options = {}) {
  const formatId = text(video.formatId)
  if (!formatId || !/^[A-Za-z0-9_.-]+$/.test(formatId)) {
    throw new DoviaScraperError('ID format media tidak valid untuk yt-dlp.', { code: 'YOUTUBE_FORMAT_ID_INVALID' })
  }
  // Re-extract the URL at download time. Platform media URLs can be short-lived;
  // selecting by format ID avoids reusing an expired direct media URL.
  const formatSelector = video.audioAvailable ? formatId : `${formatId}+bestaudio[ext=m4a]/${formatId}+bestaudio[ext=mp4]`
  let lastNotFound
  for (const command of ytDlpCandidates(options)) {
    try {
      return await runYtDlpDownload(command, result.originalUrl, formatSelector, destination, extension, options)
    } catch (error) {
      if (error.code === 'YTDLP_NOT_FOUND') {
        lastNotFound = error
        continue
      }
      throw error
    }
  }
  throw new DoviaScraperError('yt-dlp tidak ditemukan saat proses download. Jalankan setup-ytdlp.bat.', { code: 'YTDLP_NOT_FOUND', cause: lastNotFound })
}

async function extractWithYtDlp(value, options = {}) {
  let notFound
  for (const command of ytDlpCandidates(options)) {
    try {
      return await runYtDlpCommand(command, value, options)
    } catch (error) {
      if (error.code === 'YTDLP_NOT_FOUND') {
        notFound = error
        continue
      }
      throw error
    }
  }
  throw new DoviaScraperError(
    'yt-dlp belum ditemukan. Jalankan setup-ytdlp.bat atau letakkan yt-dlp.exe di folder yang sama dengan aio.js.',
    { code: 'YTDLP_NOT_FOUND', cause: notFound },
  )
}

export function platformDataFromYtDlp(info, source) {
  const allFormats = Array.isArray(info.formats) ? info.formats : []
  const isInstagram = source === 'instagram'
  const formats = allFormats
    .filter((format) => typeof format.url === 'string' && /^https?:\/\//i.test(format.url))
    .filter((format) => String(format.ext || '').toLowerCase() === 'mp4')
    // Instagram may publish a video-only MP4 and a separate audio rendition.
    // Keep video-only MP4 formats: yt-dlp will pair them with bestaudio at download time.
    .filter((format) => format.vcodec && format.vcodec !== 'none')
    .filter((format) => isInstagram || (format.acodec && format.acodec !== 'none'))
    .filter((format) => source !== 'tiktok' || !/watermark/i.test(`${format.format_note || ''} ${format.format_id || ''}`))
    .filter((format) => source !== 'tiktok' || !['download', 'download_addr'].includes(String(format.format_id || '').toLowerCase()))

  const unique = [...new Map(formats.map((format) => [format.url, format])).values()]
  unique.sort((a, b) => (Number(b.height) || 0) - (Number(a.height) || 0) || (Number(b.tbr) || 0) - (Number(a.tbr) || 0))
  const medias = unique.map((format) => {
    const size = Number(format.filesize || format.filesize_approx) || 0
    const height = Number(format.height) || 0
    const audioAvailable = Boolean(format.acodec && format.acodec !== 'none')
    return {
      url: format.url,
      quality: height ? `${height}p` : text(format.resolution) || text(format.format_note) || 'source',
      extension: 'mp4',
      size,
      formattedSize: bytes(size),
      bitrate: Number(format.tbr || format.vbr) || 0,
      formatId: text(format.format_id) || null,
      width: Number(format.width) || null,
      height: Number(format.height) || null,
      fps: Number(format.fps) || null,
      vcodec: text(format.vcodec) || null,
      acodec: text(format.acodec) || null,
      protocol: text(format.protocol) || null,
      videoAvailable: true,
      audioAvailable,
      verified: false,
      requestHeaders: format.http_headers || info.http_headers || { Referer: source === 'instagram' ? 'https://www.instagram.com/' : 'https://www.tiktok.com/' },
    }
  })
  if (!medias.length) {
    const requirement = source === 'tiktok' ? 'MP4 dengan audio + video tanpa watermark' : 'stream video MP4'
    throw new DoviaScraperError(`yt-dlp tidak menemukan ${requirement}.`, {
      code: source === 'instagram' ? 'INSTAGRAM_MP4_UNAVAILABLE' : 'TIKTOK_MP4_UNAVAILABLE',
    })
  }
  return {
    title: text(info.title) || (source === 'instagram' ? 'Instagram' : 'TikTok'),
    author: text(info.uploader) || text(info.channel),
    thumbnail: text(info.thumbnail) || text(info.thumbnails?.at(-1)?.url),
    duration: Number(info.duration) || null,
    source,
    sid: null,
    medias,
  }
}

async function platformDataWithYtDlp(value, options = {}, source) {
  const info = await extractWithYtDlp(value, options)
  return platformDataFromYtDlp(info, source)
}

async function tiktokData(value, options = {}) {
  try {
    return await platformDataWithYtDlp(value, options, 'tiktok')
  } catch (ytError) {
    if (options.signal?.aborted || ytError?.code === 'ABORTED') throw ytError
    try {
      // Compatibility fallback uses playback URLs only; downloadAddr is intentionally excluded.
      return await tiktokDataLegacy(value, options)
    } catch (legacyError) {
      // A timeout, network failure, or caller cancellation from the fallback is
      // more actionable than the earlier yt-dlp failure. Preserve that code so
      // the caller can retry or stop the inspection correctly.
      if (options.signal?.aborted || legacyError?.code === 'ABORTED') throw legacyError
      if (['REQUEST_TIMEOUT', 'NETWORK_ERROR'].includes(legacyError?.code)) throw legacyError
      const preferred = ytError.code === 'YTDLP_NOT_FOUND' ? legacyError : ytError
      throw new DoviaScraperError(`yt-dlp TikTok: ${ytError.message}; extractor bawaan: ${legacyError.message}`, {
        code: preferred.code || 'TIKTOK_SCRAPER_FAILED',
        status: preferred.status,
        cause: legacyError,
        retryable: Boolean(ytError.retryable || legacyError.retryable),
      })
    }
  }
}

async function instagramData(value, options = {}) {
  try {
    // Prefer yt-dlp's maintained Instagram extractor over the retired hard-coded GraphQL doc_id.
    return await platformDataWithYtDlp(value, options, 'instagram')
  } catch (ytError) {
    if (options.signal?.aborted || ytError?.code === 'ABORTED') throw ytError
    try {
      return await instagramDataLegacy(value, options)
    } catch (legacyError) {
      // Preserve actionable failures from the compatibility extractor instead
      // of masking them with the preceding yt-dlp error.
      if (options.signal?.aborted || legacyError?.code === 'ABORTED') throw legacyError
      if (['REQUEST_TIMEOUT', 'NETWORK_ERROR'].includes(legacyError?.code)) throw legacyError
      const preferred = ytError.code === 'YTDLP_NOT_FOUND' ? legacyError : ytError
      throw new DoviaScraperError(`yt-dlp Instagram: ${ytError.message}; extractor GraphQL lama: ${legacyError.message}`, {
        code: preferred.code || 'INSTAGRAM_SCRAPER_FAILED',
        status: preferred.status,
        cause: legacyError,
        retryable: Boolean(ytError.retryable || legacyError.retryable),
      })
    }
  }
}

async function youtubeDataWithYtDlp(value, options = {}) {
  const info = await extractWithYtDlp(value, options)
  const allFormats = Array.isArray(info.formats) ? info.formats : []
  const formats = allFormats
    .filter((f) => typeof f.url === 'string' && /^https?:\/\//i.test(f.url))
    .filter((f) => (f.vcodec && f.vcodec !== 'none') || (f.acodec && f.acodec !== 'none'))

  const unique = [...new Map(formats.map((f) => [f.url, f])).values()]
  unique.sort((a, b) => {
    const aHeight = Number(a.height) || 0, bHeight = Number(b.height) || 0
    const aRate = Number(a.tbr || a.abr || a.vbr) || 0, bRate = Number(b.tbr || b.abr || b.vbr) || 0
    return bHeight - aHeight || bRate - aRate
  })

  const medias = unique.map((f) => {
    const videoAvailable = Boolean(f.vcodec && f.vcodec !== 'none')
    const audioAvailable = Boolean(f.acodec && f.acodec !== 'none')
    const size = Number(f.filesize || f.filesize_approx) || 0
    const quality = text(f.format_note) || text(f.resolution) || (Number(f.height) ? `${f.height}p` : text(f.format)) || 'source'
    return {
      url: f.url,
      quality,
      extension: text(f.ext) || 'mp4',
      size,
      formattedSize: bytes(size),
      bitrate: Number(f.tbr || f.abr || f.vbr) || 0,
      formatId: text(f.format_id) || null,
      width: Number(f.width) || null,
      height: Number(f.height) || null,
      fps: Number(f.fps) || null,
      vcodec: text(f.vcodec) || null,
      acodec: text(f.acodec) || null,
      codecString: text(f.codec_string) || text(f.codecs) || text(f.video_codec_string) || null,
      protocol: text(f.protocol) || null,
      videoAvailable,
      audioAvailable,
      // The URL was extracted by yt-dlp but not probed with an extra request.
      verified: false,
      requestHeaders: f.http_headers || info.http_headers || { Referer: 'https://www.youtube.com/' },
    }
  })

  if (!medias.length) {
    const found = allFormats.length
    throw new DoviaScraperError(
      found
        ? 'yt-dlp memperoleh metadata, tetapi tidak menemukan URL HTTP(S) langsung. Video mungkin memakai format stream tersegmentasi atau memerlukan akses tambahan.'
        : 'yt-dlp tidak mengembalikan format media untuk video ini.',
      { code: 'YOUTUBE_DIRECT_FORMATS_UNAVAILABLE' },
    )
  }

  const thumbnail = text(info.thumbnail) || text(info.thumbnails?.at(-1)?.url)
  return {
    title: text(info.title),
    author: text(info.uploader) || text(info.channel),
    thumbnail,
    duration: Number(info.duration) || null,
    source: 'youtube',
    sid: null,
    medias,
  }
}

async function youtubeData(value, options = {}) {
  try {
    return await youtubeDataWithYtDlp(value, options)
  } catch (error) {
    if (options.signal?.aborted || error?.code === 'ABORTED') throw error
    // Keep the original extractor as a compatibility fallback when yt-dlp is not installed.
    if (error.code !== 'YTDLP_NOT_FOUND') throw error
    try {
      return await youtubeDataLegacy(value, options)
    } catch (legacyError) {
      if (options.signal?.aborted || legacyError?.code === 'ABORTED') throw legacyError
      if (['REQUEST_TIMEOUT', 'NETWORK_ERROR'].includes(legacyError?.code)) throw legacyError
      throw new DoviaScraperError(
        `${error.message} Extractor YouTube bawaan juga gagal: ${legacyError.message}`,
        { code: 'YTDLP_REQUIRED', cause: legacyError, retryable: false },
      )
    }
  }
}

async function youtubeDataLegacy(value, options) {
  const c = client(options, 'https://www.youtube.com'), id = urlOf(value).searchParams.get('v') || urlOf(value).pathname.split('/').filter(Boolean).pop()
  if (!/^[\w-]{11}$/.test(id || '')) throw new DoviaScraperError('Video ID YouTube tidak valid', { code: 'INVALID_INPUT' })
  const html = await request(c, `https://www.youtube.com/watch?v=${id}&hl=en`, 'YouTube', { json: false, page: true, cookies: false })
  const key = html.match(/"INNERTUBE_API_KEY":"([^"]+)"/)?.[1] || 'AIzaSyAO_FJ2SlqU8Q4STEHLGCilw_Y9_11qcW8', visitor = html.match(/"VISITOR_DATA":"([^"]+)"/)?.[1] || ''
  let player = null
  for (const [name, cid, version, ua, extra] of YT_CLIENTS) {
    const data = await request(c, `https://www.youtube.com/youtubei/v1/player?key=${key}&prettyPrint=false`, 'YouTube InnerTube', { method: 'POST', body: JSON.stringify({ context: { client: { clientName: name, clientVersion: version, hl: 'en', gl: 'ID', visitorData: visitor, ...extra } }, videoId: id, contentCheckOk: true, racyCheckOk: true }), extra: { 'Content-Type': 'application/json', 'X-YouTube-Client-Name': cid, 'X-YouTube-Client-Version': version, 'User-Agent': ua, Referer: `https://www.youtube.com/watch?v=${id}`, ...(visitor ? { 'X-Goog-Visitor-Id': visitor } : {}) } })
    if (data.playabilityStatus?.status === 'OK') { player = data; break }
  }
  if (!player?.streamingData) throw new DoviaScraperError('Video YouTube tidak tersedia', { code: 'YOUTUBE_UNAVAILABLE' })
  const muxed = (player.streamingData.formats || []).filter((f) => f.url).map(youtubeFormat)
  const adaptive = (player.streamingData.adaptiveFormats || []).filter((f) => f.url).map(youtubeFormat)
  const audio = adaptive.filter((m) => !m.videoAvailable).sort((a, b) => b.bitrate - a.bitrate)
  const video = adaptive.filter((m) => m.videoAvailable && !m.audioAvailable).sort((a, b) => b.size - a.size)
  const selected = [...new Map([...muxed, audio[0], video[0]].filter(Boolean).map((m) => [m.url, m])).values()]
  const verified = []
  let lastProbeError = null
  for (const media of selected) { try { verified.push(await probe(media, c, 'https://www.youtube.com/')) } catch (error) { if (c.signal?.aborted || error?.code === 'ABORTED') throw error; if (['REQUEST_TIMEOUT', 'NETWORK_ERROR'].includes(error?.code)) lastProbeError = error; continue } }
  if (!verified.some((m) => m.videoAvailable && m.audioAvailable)) { if (lastProbeError) throw lastProbeError; throw new DoviaScraperError('Format YouTube tidak valid', { code: 'YOUTUBE_MEDIA_UNAVAILABLE' }) }
  const thumbs = player.videoDetails?.thumbnail?.thumbnails || []
  return { title: text(player.videoDetails?.title), author: text(player.videoDetails?.author), thumbnail: text(thumbs.at(-1)?.url), duration: Number(player.videoDetails?.lengthSeconds) || null, source: 'youtube', sid: null, medias: verified }
}
function normalize(data, value, baseUrl, service) {
  const proxy = service === 'downvideo'
  const medias = (data.medias || []).map((m, index) => {
    const id = Buffer.from(String(index)).toString('base64'), url = text(m.url), download = proxy ? new URL('/wp-content/plugins/aio-video-downloader/download.php', `${baseUrl}/`) : null
    if (download) { download.searchParams.set('source', data.source); download.searchParams.set('media', id); if (data.sid) download.searchParams.set('sid', data.sid) }
    const extension = text(m.extension).toLowerCase()
    return {
      index, id, quality: text(m.quality), extension,
      size: Number(m.size) || 0, formattedSize: text(m.formattedSize),
      bitrate: Number(m.bitrate) || 0, formatId: text(m.formatId) || null,
      width: Number(m.width) || null, height: Number(m.height) || null,
      fps: Number(m.fps) || null, vcodec: text(m.vcodec) || null,
      acodec: text(m.acodec) || null, codecString: text(m.codecString) || null, protocol: text(m.protocol) || null,
      videoAvailable: m.videoAvailable !== false,
      audioAvailable: m.audioAvailable !== false,
      isAudio: (!m.videoAvailable && m.audioAvailable) || ['mp3', 'm4a', 'aac', 'opus'].includes(extension),
      verified: Boolean(m.verified), contentType: text(m.contentType) || null,
      requestHeaders: m.requestHeaders || null,
      requiresMuxing: m.videoAvailable !== false && m.audioAvailable === false,
      directUrl: url, downloadUrl: url, proxyUrl: download?.toString() || null,
    }
  }).filter((m) => m.directUrl)
  if (!medias.length) throw new DoviaScraperError('Media tidak ditemukan', { code: 'NO_MEDIA' })
  const videos = medias.filter((m) => m.videoAvailable).sort((a, b) => b.size - a.size), muxed = videos.filter((m) => m.audioAvailable), only = videos.filter((m) => !m.audioAvailable)
  const thumbnail = text(data.thumbnail)
  return { ok: true, service, originalUrl: value, title: text(data.title) || 'Tanpa judul', author: text(data.author) || null, thumbnail: thumbnail.startsWith('data:') ? null : thumbnail || null, duration: data.duration ?? null, source: text(data.source), count: medias.length, medias, bestVideo: muxed[0] || videos[0] || null, bestVideoOnly: only[0] || null, bestAudio: medias.filter((m) => m.isAudio).sort((a, b) => b.size - a.size)[0] || null }
}
async function choose(primary, secondary, service) {
  try { return { data: await primary(), service } } catch (first) {
    log(secondary.client, 'warn', 'primary failed', { code: first.code })
    try { return { data: await secondary.run(), service: 'downvideo' } } catch (second) {
      const combined = new DoviaScraperError(
        `${first.message}; fallback ${second.code || 'ERROR'}: ${second.message}`,
        { code: first.code || 'SCRAPER_ERROR', status: first.status, cause: second, retryable: Boolean(first.retryable) },
      )
      combined.fallbackCode = second.code || 'SCRAPER_ERROR'
      combined.fallbackStatus = second.status ?? null
      throw combined
    }
  }
}
function isPlatform(url, hosts, path) {
  const value = urlOf(url)
  return hosts.some((h) => value.hostname === h || value.hostname.endsWith(`.${h}`)) && (!path || path.test(value.pathname))
}
/**
 * Scrape link video untuk Dovia dengan fallback platform resmi.
 * @param {string} videoUrl - URL video
 * @param {{baseUrl?:string,userAgent?:string,retries?:number,requestTimeoutMs?:number,signal?:AbortSignal,logger?:Function}} [options]
 * @returns {Promise<object>}
 */
export async function doviaDl(videoUrl, options = {}) {
  const c = client(options)
  try {
    const value = await expand(videoUrl, c)
    let picked
    if (isPlatform(value, ['youtube.com'], /^\/(watch|shorts|live|embed)/) || urlOf(value).hostname === 'youtu.be') picked = await choose(() => youtubeData(value, options), { run: () => legacyFallbackData(value, c), client: c }, 'downvideo-youtube-fallback')
    else if (isPlatform(value, ['instagram.com', 'instagr.am'], /^\/(p|reel|reels|tv)\//)) picked = await choose(() => instagramData(value, options), { run: () => legacyFallbackData(value, c), client: c }, 'instagram')
    else if (isPlatform(value, ['tiktok.com'], /^\/(@[^/]+\/video\/|v\/|t\/)/)) picked = { data: await tiktokData(value, options), service: 'tiktok' }
    else picked = { data: await legacyFallbackData(value, c), service: 'downvideo' }
    return normalize(picked.data, value, c.baseUrl, picked.service)
  } catch (error) {
    const messages = {
      BOT_CHALLENGE: 'Proteksi browser tidak dapat dilewati.',
      HTTP_403: 'Akses ditolak.',
      HTTP_429: 'Rate limit tercapai.',
      TIKTOK_MEDIA_UNAVAILABLE: 'Media TikTok tidak tersedia.',
      TIKTOK_MP4_UNAVAILABLE: 'TikTok tidak menyediakan format MP4 tanpa watermark yang dapat dipakai untuk video ini.',
      TIKTOK_LOGIN_REQUIRED: 'TikTok meminta login atau membatasi akses. Coba lagi nanti atau gunakan cookie browser yang sudah login.',
      TIKTOK_ACCESS_BLOCKED: 'TikTok menolak akses ke media. Periksa versi yt-dlp atau coba lagi nanti.',
      INSTAGRAM_DATA_MISSING: 'Media Instagram tidak publik.',
      INSTAGRAM_MP4_UNAVAILABLE: 'yt-dlp tidak menemukan stream video MP4 untuk postingan Instagram ini.',
      INSTAGRAM_LOGIN_REQUIRED: 'Instagram meminta login atau membatasi akses. Coba lagi beberapa menit kemudian; bila perlu, atur YTDLP_COOKIES_FROM_BROWSER=chrome atau edge.',
      INSTAGRAM_ACCESS_BLOCKED: 'Instagram menolak akses ke media. Coba lagi nanti atau gunakan cookie browser yang sudah login.',
      YOUTUBE_UNAVAILABLE: 'Video YouTube tidak tersedia.',
      YOUTUBE_LOGIN_REQUIRED: 'YouTube meminta login atau membatasi akses video ini.',
      YOUTUBE_ACCESS_BLOCKED: 'YouTube menolak akses ke media. Coba perbarui yt-dlp atau gunakan cookie browser yang sah.',
      YTDLP_NOT_FOUND: 'yt-dlp belum terpasang. Jalankan setup-ytdlp.bat terlebih dahulu.',
      YTDLP_JS_RUNTIME_ERROR: 'Komponen JavaScript yt-dlp gagal dijalankan. Pastikan Node.js 22+ tersedia di PATH dan internet dapat mengakses npm.',
    }
    const normalized = error instanceof DoviaScraperError
      ? error
      : new DoviaScraperError(error?.message || 'Terjadi kesalahan yang tidak diketahui.', { cause: error })
    const why = messages[normalized.code] || normalized.message || 'Gagal mengambil media.'

    log(c, 'error', 'scrape failed', {
      code: normalized.code,
      status: normalized.status,
    })

    return {
      ok: false,
      originalUrl: typeof videoUrl === 'string' ? videoUrl : String(videoUrl ?? ''),
      code: normalized.code || 'SCRAPER_ERROR',
      why,
      status: normalized.status ?? null,
      retryable: Boolean(normalized.retryable),
      fallbackCode: normalized.fallbackCode ?? null,
      fallbackStatus: normalized.fallbackStatus ?? null,
    }
  }
}

// --- Download engine (v4) ----------------------------------------------------

function resolutionScore(media) {
  const height = Number(media.height) || Number(String(media.quality || '').match(/(?:x|\/)(\d{3,4})/)?.[1]) || Number(String(media.quality || '').match(/(\d{3,4})p/i)?.[1]) || 0
  return height * 1_000_000 + (Number(media.bitrate) || 0) * 100 + (Number(media.size) || 0) / 1_000_000
}

function vp09CodecMatch(media) {
  // yt-dlp usually normalizes its vcodec field to the family name ('vp9').
  // Some extractors also expose the full RFC 6381 codec string, e.g.
  // 'vp09.00.40.08' or 'vp09.00.40.08.00'. Prefer that detail when present.
  const candidates = [media?.codecString, media?.codecs, media?.vcodec]
    .filter((value) => typeof value === 'string' && value.trim())
    .map((value) => value.trim().toLowerCase())
  const detailed = candidates.flatMap((value) => value.match(/vp09\.\d{2}\.\d{2}\.\d{2}(?:\.\d{2})?/g) || [])
  if (detailed.length) {
    const exact = detailed.find((value) => /^vp09\.00\.40\.08(?:\.00)?$/.test(value))
    return exact ? { matched: true, label: exact, exact: true } : { matched: false, label: '', exact: false }
  }

  // If only the generic codec family is supplied, retain VP9 formats, but do
  // not falsely claim the profile/level/bit-depth are confirmed.
  const genericVp9 = candidates.some((value) => /^(?:vp9(?:\.0)?|vp09)$/.test(value))
  return genericVp9
    ? { matched: true, label: 'VP9 (detail codec tidak disediakan)', exact: false }
    : { matched: false, label: '', exact: false }
}

function resolutionHeight(media) {
  const direct = Number(media?.height)
  if (Number.isFinite(direct) && direct > 0) return direct
  const quality = String(media?.quality || '')
  const dimensions = quality.match(/(\d{3,5})\s*[x×]\s*(\d{3,5})/i)
  if (dimensions) return Number(dimensions[2]) || Number(dimensions[1]) || 0
  const p = quality.match(/\b(\d{3,4})p\b/i)
  return p ? Number(p[1]) : 0
}

function candidateRank(media) {
  const codec = vp09CodecMatch(media)
  const protocol = String(media?.protocol || '').toLowerCase()
  const progressive = /^(https?|http)$/.test(protocol) || !protocol
  return [
    Number(media?.audioAvailable === true),        // already contains audio + video
    Number(codec.exact),                           // exact vp09.00.40.08 beats generic VP9
    Number(Boolean(text(media?.formatId))),         // can be re-resolved by yt-dlp at download time
    Number(progressive),                           // prefer a direct progressive HTTP(S) source
    Number(media?.fps) || 0,
    Number(media?.bitrate) || 0,
    Number(media?.size) || 0,
  ]
}

function compareCandidates(a, b) {
  const left = candidateRank(a), right = candidateRank(b)
  for (let i = 0; i < Math.max(left.length, right.length); i += 1) {
    if ((right[i] || 0) !== (left[i] || 0)) return (right[i] || 0) - (left[i] || 0)
  }
  return String(a.formatId || '').localeCompare(String(b.formatId || ''), undefined, { numeric: true })
}

function dedupeByResolution(mediaList) {
  const groups = new Map()
  for (const media of mediaList) {
    const height = resolutionHeight(media)
    // Unknown resolutions are grouped only by their normalized quality label.
    const key = height ? `height:${height}` : `label:${String(media.quality || 'source').trim().toLowerCase()}`
    const current = groups.get(key)
    if (!current || compareCandidates(media, current) < 0) groups.set(key, media)
  }
  return [...groups.values()].sort((a, b) => {
    const heightDiff = resolutionHeight(b) - resolutionHeight(a)
    if (heightDiff) return heightDiff
    return resolutionScore(b) - resolutionScore(a)
  })
}

export function getVideoChoices(result) {
  if (!result?.ok || !Array.isArray(result.medias)) return []
  const isYoutube = String(result.source || '').toLowerCase() === 'youtube'

  const source = String(result.source || '').toLowerCase()
  const canPairAudioWithYtDlp = isYoutube || source === 'instagram'

  if (canPairAudioWithYtDlp) {
    // YouTube and Instagram can expose video-only MP4 streams. Keep them in
    // the quality list; downloadWithYtDlp will pair a compatible audio stream.
    const candidates = result.medias
      .filter((media) => media.videoAvailable === true && !media.isAudio && String(media.extension || '').toLowerCase() === 'mp4' && media.directUrl && text(media.formatId))
      .map((media) => {
        const codec = vp09CodecMatch(media)
        return {
          ...media,
          codecLabel: codec.matched ? codec.label : (text(media.vcodec) || 'codec tidak diketahui'),
          codecExact: codec.exact,
          mergePlan: media.audioAvailable ? 'already-muxed' : 'video-plus-bestaudio',
        }
      })
    return dedupeByResolution(candidates)
  }

  // TikTok choices remain progressive audio+video MP4 to avoid losing its
  // no-watermark selection behavior.
  return dedupeByResolution(result.medias.filter((media) =>
    media.videoAvailable === true && media.audioAvailable === true && !media.isAudio && String(media.extension || '').toLowerCase() === 'mp4' && media.directUrl,
  ))
}

function isAudioDownloadSupported(result) {
  const source = String(result?.source || '').toLowerCase()
  if (!['youtube', 'tiktok'].includes(source)) return false
  try {
    const host = new URL(result?.originalUrl).hostname.toLowerCase().replace(/^www\./, '')
    if (source === 'youtube') return host === 'youtu.be' || host === 'youtube.com' || host.endsWith('.youtube.com')
    return host === 'tiktok.com' || host.endsWith('.tiktok.com')
  } catch {
    return false
  }
}

/** Return the single fixed MP3 option for supported audio platforms. */
export function getAudioChoices(result) {
  if (!result?.ok || !isAudioDownloadSupported(result)) return []
  return [{
    index: 0,
    formatIndex: 1,
    mediaType: 'audio',
    quality: 'MP3 192 kbps',
    extension: 'mp3',
  }]
}

function chooseBestAudio(result) {
  const candidates = result.medias.filter((media) => media.audioAvailable && !media.videoAvailable && media.directUrl)
  return result.bestAudio?.directUrl ? result.bestAudio : candidates.sort((a, b) => resolutionScore(b) - resolutionScore(a))[0] || null
}

function needsFfmpeg(media) {
  const protocol = String(media.protocol || '').toLowerCase()
  const url = String(media.directUrl || '').toLowerCase()
  const ext = String(media.extension || '').toLowerCase()
  return /m3u8|hls|dash/.test(protocol) || /\.m3u8(?:\?|$)|\/hls_playlist\//.test(url) || ['m3u8', 'mpd'].includes(ext)
}

function safeFilePart(value) {
  let name = String(value || 'video')
    .normalize('NFKC')
    .replace(/[<>:"/\\|?*\x00-\x1F]/g, '_')
    .replace(/[. ]+$/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 120)
  if (!name || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(name)) name = `video-${Date.now()}`
  return name
}

const HARD_LINK_UNAVAILABLE = new Set(['EPERM', 'ENOTSUP', 'EOPNOTSUPP', 'EXDEV', 'EMLINK'])

/**
 * Commit a completed temporary download without ever overwriting an existing file.
 * Hard-link creation is an atomic, exclusive operation. Filesystems that do not
 * support hard links fall back to an exclusive copy.
 */
export async function commitDownloadedFile(tempPath, outputDir, baseName, extension = 'mp4') {
  let suffix = 0

  while (true) {
    const fileName = `${baseName}${suffix ? ` (${suffix})` : ''}.${extension}`
    const destination = resolve(outputDir, fileName)

    try {
      await link(tempPath, destination)
      await rm(tempPath, { force: true }).catch(() => {})
      return { path: destination, fileName }
    } catch (error) {
      if (error?.code === 'EEXIST') {
        suffix += 1
        continue
      }
      if (!HARD_LINK_UNAVAILABLE.has(error?.code)) throw error
    }

    try {
      await copyFile(tempPath, destination, fsConstants.COPYFILE_EXCL)
      await rm(tempPath, { force: true }).catch(() => {})
      return { path: destination, fileName }
    } catch (error) {
      if (error?.code === 'EEXIST') {
        suffix += 1
        continue
      }
      await rm(destination, { force: true }).catch(() => {})
      throw error
    }
  }
}

function outputExtension(video, audio = null) {
  const videoExt = String(video.extension || '').toLowerCase()
  const audioExt = String(audio?.extension || '').toLowerCase()
  if (!audio) return ['mp4', 'webm', 'mkv', 'mov', 'avi'].includes(videoExt) ? videoExt : 'mp4'
  if (videoExt === 'mp4' && ['m4a', 'mp4', 'aac'].includes(audioExt)) return 'mp4'
  if (videoExt === 'webm' && ['webm', 'opus'].includes(audioExt)) return 'webm'
  return 'mkv'
}

function mediaHeaders(media, defaultReferer = '') {
  const source = media?.requestHeaders && typeof media.requestHeaders === 'object' ? media.requestHeaders : {}
  const allowed = new Map()
  for (const [key, value] of Object.entries(source)) {
    if (value == null || /^(host|content-length|connection|transfer-encoding)$/i.test(key)) continue
    if (!/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(key)) continue
    allowed.set(key.toLowerCase(), [key, String(value)])
  }
  if (!allowed.has('user-agent')) allowed.set('user-agent', ['User-Agent', UA])
  if (defaultReferer && !allowed.has('referer')) allowed.set('referer', ['Referer', defaultReferer])
  return [...allowed.values()]
}

function ffmpegHeaderString(media, defaultReferer) {
  return mediaHeaders(media, defaultReferer).map(([key, value]) => `${key}: ${value}\r\n`).join('')
}

async function downloadHttpMedia(media, destination, options = {}) {
  const headers = Object.fromEntries(mediaHeaders(media, options.referer || ''))
  headers.Accept = '*/*'
  const timeoutMs = int(options.timeoutMs, 900_000, 5_000, 3_600_000)
  const timeout = AbortSignal.timeout(timeoutMs)
  const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout
  let response
  try {
    response = await fetch(media.directUrl, { method: 'GET', headers, redirect: 'follow', signal })
  } catch (cause) {
    const code = options.signal?.aborted ? 'ABORTED' : cause?.name === 'TimeoutError' ? 'DOWNLOAD_TIMEOUT' : 'DOWNLOAD_NETWORK_ERROR'
    throw new DoviaScraperError(`Gagal membuka URL media: ${cause.message}`, { code, cause, retryable: true })
  }
  if (!response.ok || !response.body) {
    const detail = (await response.text().catch(() => '')).replace(/\s+/g, ' ').slice(0, 180)
    throw new DoviaScraperError(`Download media HTTP ${response.status}${detail ? `: ${detail}` : ''}`, { code: `DOWNLOAD_HTTP_${response.status}`, status: response.status, retryable: [408, 425, 429, 502, 503, 504].includes(response.status) })
  }
  const contentType = (response.headers.get('content-type') || '').toLowerCase()
  if (contentType.includes('text/html')) {
    await response.body.cancel().catch(() => {})
    throw new DoviaScraperError('Server mengembalikan HTML, bukan file media. Link mungkin kedaluwarsa atau membutuhkan akses tambahan.', { code: 'DOWNLOAD_NOT_MEDIA' })
  }

  const total = Number(response.headers.get('content-length')) || Number(media.size) || 0
  let received = 0
  let lastUpdate = 0
  const meter = new Transform({
    transform(chunk, encoding, callback) {
      received += chunk.length
      const now = Date.now()
      if (now - lastUpdate > 250) {
        lastUpdate = now
        options.onProgress?.({ received, total, percent: total ? received / total * 100 : null })
      }
      callback(null, chunk)
    },
  })
  try {
    await pipeline(Readable.fromWeb(response.body), meter, createWriteStream(destination))
    options.onProgress?.({ received, total: total || received, percent: 100 })
    return { bytes: received, contentType }
  } catch (cause) {
    throw new DoviaScraperError(`Gagal menyimpan file media: ${cause.message}`, { code: 'DOWNLOAD_WRITE_FAILED', cause })
  }
}

function ffmpegCandidates(options = {}) {
  const configured = text(options.ffmpegPath || process.env.FFMPEG_PATH)
  const executable = process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg'
  return [...new Set([configured, resolve(MODULE_DIR, executable), resolve(process.cwd(), executable), executable].filter(Boolean))]
}

function runFfmpeg(command, args, options = {}) {
  const timeoutMs = int(options.timeoutMs, 1_800_000, 10_000, 7_200_000)
  return new Promise((resolvePromise, rejectPromise) => {
    let stderr = ''
    let pending = ''
    let settled = false
    let timedOut = false
    let timer
    let lastProgress = {}
    let child

    const cleanup = () => {
      if (timer) clearTimeout(timer)
      options.signal?.removeEventListener('abort', onAbort)
    }
    const fail = (error) => {
      if (settled) return
      settled = true
      cleanup()
      rejectPromise(error)
    }
    const onAbort = () => {
      child?.kill()
      fail(new DoviaScraperError('Download dibatalkan.', { code: 'ABORTED' }))
    }
    try {
      child = spawn(command, args, { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] })
    } catch (cause) {
      fail(new DoviaScraperError(`Tidak dapat menjalankan FFmpeg: ${cause.message}`, { code: 'FFMPEG_NOT_FOUND', cause }))
      return
    }
    if (options.signal?.aborted) {
      onAbort()
      return
    }
    options.signal?.addEventListener('abort', onAbort, { once: true })
    timer = setTimeout(() => {
      timedOut = true
      child.kill()
    }, timeoutMs)
    timer.unref?.()

    child.stderr.setEncoding('utf8')
    child.stderr.on('data', (chunk) => {
      stderr += chunk
      pending += chunk
      const lines = pending.split(/\r?\n/)
      pending = lines.pop() || ''
      for (const line of lines) {
        const separator = line.indexOf('=')
        if (separator < 1) continue
        const key = line.slice(0, separator), value = line.slice(separator + 1)
        lastProgress[key] = value
        if (key === 'progress') {
          const seconds = Number(lastProgress.out_time_ms || lastProgress.out_time_us) / 1_000_000
          options.onProgress?.({ seconds: Number.isFinite(seconds) ? seconds : 0, totalSeconds: Number(options.duration) || 0, percent: Number(options.duration) && Number.isFinite(seconds) ? Math.min(100, seconds / Number(options.duration) * 100) : null, speed: lastProgress.speed || '' })
          lastProgress = {}
        }
      }
      if (stderr.length > 64 * 1024) stderr = stderr.slice(-64 * 1024)
    })
    child.on('error', (cause) => {
      const code = cause.code === 'ENOENT' ? 'FFMPEG_NOT_FOUND' : 'FFMPEG_SPAWN_FAILED'
      fail(new DoviaScraperError(`Tidak dapat menjalankan FFmpeg (${command}): ${cause.message}`, { code, cause }))
    })
    child.on('close', (exitCode) => {
      if (settled) return
      settled = true
      cleanup()
      if (timedOut) {
        rejectPromise(new DoviaScraperError(`FFmpeg melewati batas waktu ${timeoutMs} ms.`, { code: 'FFMPEG_TIMEOUT', retryable: true }))
      } else if (exitCode !== 0) {
        rejectPromise(new DoviaScraperError(`FFmpeg gagal (exit ${exitCode}): ${stderr.replace(/\s+/g, ' ').trim().slice(-1200) || 'tidak ada detail error'}`, { code: 'FFMPEG_FAILED' }))
      } else {
        resolvePromise({ stderr: stderr.trim() })
      }
    })
  })
}

async function runFfmpegWithLookup(args, options = {}) {
  let lastNotFound
  for (const command of ffmpegCandidates(options)) {
    try {
      return await runFfmpeg(command, args, options)
    } catch (error) {
      if (error.code === 'FFMPEG_NOT_FOUND') {
        lastNotFound = error
        continue
      }
      throw error
    }
  }
  throw new DoviaScraperError('FFmpeg belum ditemukan. Jalankan setup-ytdlp.bat atau instal FFmpeg, lalu buka ulang CMD.', { code: 'FFMPEG_NOT_FOUND', cause: lastNotFound })
}

function ffprobeCandidates(options = {}) {
  const configured = text(options.ffprobePath || process.env.FFPROBE_PATH)
  const ffmpegConfigured = text(options.ffmpegPath || process.env.FFMPEG_PATH)
  const executable = process.platform === 'win32' ? 'ffprobe.exe' : 'ffprobe'
  const sibling = ffmpegConfigured ? resolve(dirname(ffmpegConfigured), executable) : ''
  return [...new Set([
    configured,
    sibling,
    resolve(MODULE_DIR, executable),
    resolve(process.cwd(), executable),
    executable,
  ].filter(Boolean))]
}

function runFfprobe(command, filePath, options = {}) {
  const timeoutMs = int(options.ffprobeTimeoutMs, 30_000, 1_000, 120_000)
  const args = ['-v', 'error', '-show_entries', 'stream=codec_type,codec_name,width,height,sample_rate,channels', '-of', 'json', filePath]
  return new Promise((resolvePromise, rejectPromise) => {
    let stdoutText = ''
    let stderrText = ''
    let timer
    let settled = false
    let timedOut = false
    let child
    const finish = (error, value) => {
      if (settled) return
      settled = true
      if (timer) clearTimeout(timer)
      options.signal?.removeEventListener('abort', onAbort)
      if (error) rejectPromise(error)
      else resolvePromise(value)
    }
    const onAbort = () => {
      child?.kill()
      finish(new DoviaScraperError('Validasi file dibatalkan.', { code: 'ABORTED' }))
    }
    try {
      child = spawn(command, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
    } catch (cause) {
      finish(new DoviaScraperError(`Tidak dapat menjalankan FFprobe (${command}): ${cause.message}`, { code: 'FFPROBE_NOT_FOUND', cause }))
      return
    }
    if (options.signal?.aborted) { onAbort(); return }
    options.signal?.addEventListener('abort', onAbort, { once: true })
    timer = setTimeout(() => { timedOut = true; child.kill() }, timeoutMs)
    timer.unref?.()
    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')
    child.stdout.on('data', (chunk) => {
      stdoutText += chunk
      if (stdoutText.length > 2 * 1024 * 1024) child.kill()
    })
    child.stderr.on('data', (chunk) => {
      stderrText += chunk
      if (stderrText.length > 32 * 1024) stderrText = stderrText.slice(-32 * 1024)
    })
    child.on('error', (cause) => {
      finish(new DoviaScraperError(`Tidak dapat menjalankan FFprobe (${command}): ${cause.message}`, { code: cause.code === 'ENOENT' ? 'FFPROBE_NOT_FOUND' : 'FFPROBE_SPAWN_FAILED', cause }))
    })
    child.on('close', (exitCode) => {
      if (timedOut) {
        finish(new DoviaScraperError(`FFprobe melewati batas waktu ${timeoutMs} ms.`, { code: 'FFPROBE_TIMEOUT' }))
        return
      }
      if (exitCode !== 0) {
        finish(new DoviaScraperError(`FFprobe gagal membaca file: ${stderrText.trim().slice(-800) || `exit ${exitCode}`}`, { code: 'FFPROBE_INVALID_OUTPUT' }))
        return
      }
      try { finish(null, JSON.parse(stdoutText)) }
      catch (cause) { finish(new DoviaScraperError(`Output FFprobe tidak valid: ${cause.message}`, { code: 'FFPROBE_INVALID_OUTPUT', cause })) }
    })
  })
}

export async function validateAudioVideoFile(filePath, options = {}) {
  let lastNotFound
  for (const command of ffprobeCandidates(options)) {
    let metadata
    try {
      metadata = await runFfprobe(command, filePath, options)
    } catch (error) {
      if (error.code === 'FFPROBE_NOT_FOUND') { lastNotFound = error; continue }
      throw error
    }
    const streams = Array.isArray(metadata.streams) ? metadata.streams : []
    const videoStreams = streams.filter((stream) => stream.codec_type === 'video')
    const audioStreams = streams.filter((stream) => stream.codec_type === 'audio')
    if (!videoStreams.length) {
      throw new DoviaScraperError('File hasil download tidak memiliki stream video. File tidak akan ditandai berhasil.', { code: 'OUTPUT_MISSING_VIDEO' })
    }
    if (!audioStreams.length) {
      throw new DoviaScraperError('File hasil download tidak memiliki stream audio. File tidak akan ditandai berhasil.', { code: 'OUTPUT_MISSING_AUDIO' })
    }
    return {
      verified: true,
      videoStreams: videoStreams.length,
      audioStreams: audioStreams.length,
      videoCodec: videoStreams[0].codec_name || null,
      audioCodec: audioStreams[0].codec_name || null,
    }
  }
  throw new DoviaScraperError('FFprobe tidak ditemukan. Instal FFmpeg lengkap (termasuk ffprobe.exe); file tidak akan ditandai berhasil tanpa validasi audio-video.', { code: 'FFPROBE_NOT_FOUND', cause: lastNotFound })
}

export async function validateAudioFile(filePath, options = {}) {
  let lastNotFound
  for (const command of ffprobeCandidates(options)) {
    let metadata
    try {
      metadata = await runFfprobe(command, filePath, options)
    } catch (error) {
      if (error.code === 'FFPROBE_NOT_FOUND') { lastNotFound = error; continue }
      throw error
    }

    const streams = Array.isArray(metadata.streams) ? metadata.streams : []
    const audioStreams = streams.filter((stream) => stream.codec_type === 'audio')
    if (!audioStreams.length) {
      throw new DoviaScraperError('File hasil download tidak memiliki stream audio.', { code: 'OUTPUT_MISSING_AUDIO' })
    }
    const audioCodec = String(audioStreams[0].codec_name || '').toLowerCase()
    if (audioCodec !== 'mp3') {
      throw new DoviaScraperError('File hasil download bukan audio MP3 yang valid.', { code: 'OUTPUT_INVALID_AUDIO_FORMAT' })
    }
    return {
      verified: true,
      audioStreams: audioStreams.length,
      audioCodec,
      sampleRate: Number(audioStreams[0].sample_rate) || null,
      channels: Number(audioStreams[0].channels) || null,
    }
  }
  throw new DoviaScraperError('FFprobe tidak ditemukan. Instal FFmpeg lengkap (termasuk ffprobe.exe); file tidak akan ditandai berhasil tanpa validasi audio.', { code: 'FFPROBE_NOT_FOUND', cause: lastNotFound })
}

async function downloadWithFfmpeg(video, audio, destination, options = {}) {
  const args = ['-hide_banner', '-nostdin', '-y', '-loglevel', 'error', '-progress', 'pipe:2']
  const defaultReferer = options.referer || (String(options.source || '').toLowerCase() === 'youtube' ? 'https://www.youtube.com/' : '')
  const addInput = (media) => {
    const headers = ffmpegHeaderString(media, defaultReferer)
    if (headers) args.push('-headers', headers)
    args.push('-i', media.directUrl)
  }
  addInput(video)
  if (audio) addInput(audio)
  if (audio) args.push('-map', '0:v:0', '-map', '1:a:0')
  else args.push('-map', '0')
  args.push('-c', 'copy', '-max_muxing_queue_size', '2048', '-shortest')
  if (destination.toLowerCase().endsWith('.mp4')) args.push('-movflags', '+faststart')
  args.push(destination)
  return runFfmpegWithLookup(args, { ...options, duration: options.duration })
}

export async function downloadMedia(result, selectedMedia, options = {}) {
  if (!result?.ok) throw new DoviaScraperError('Hasil scraping tidak valid.', { code: 'INVALID_RESULT' })
  const video = typeof selectedMedia === 'number'
    ? result.medias.find((media) => media.index === selectedMedia)
    : selectedMedia
  if (!video?.videoAvailable || !video.directUrl) throw new DoviaScraperError('Format video yang dipilih tidak valid.', { code: 'INVALID_FORMAT' })

  // Any yt-dlp-backed platform format can be re-resolved at download time.
  // Video-only choices are paired with an MP4-compatible audio rendition if needed.
  const useYtDlp = ['youtube', 'tiktok', 'instagram'].includes(String(result.source || '').toLowerCase()) && Boolean(text(video.formatId))
  const audio = video.audioAvailable ? null : (useYtDlp ? chooseBestAudio(result) : chooseBestAudio(result))
  if (!video.audioAvailable && !audio && !useYtDlp) {
    throw new DoviaScraperError('Format ini hanya berisi video, tetapi stream audio terpisah tidak ditemukan.', { code: 'AUDIO_FORMAT_MISSING' })
  }
  const useFfmpeg = !useYtDlp && (Boolean(audio) || needsFfmpeg(video))
  // Matroska is a safe output container for VP9 plus whichever audio codec
  // yt-dlp selects (Opus/AAC/etc.); avoid forcing an incompatible WebM/MP4 mux.
  // This build displays MP4 choices only and requires MP4 output. For separate
  // YouTube streams, the selector above restricts audio to MP4-compatible M4A/MP4.
  const extension = 'mp4'
  const outputDir = resolve(options.outputDir || resolve(MODULE_DIR, 'downloads'))
  await mkdir(outputDir, { recursive: true })
  const baseName = safeFilePart(options.fileName || result.title || 'video')
  // A unique temporary path prevents concurrent jobs from sharing a partial file.
  // The final user-facing name is selected atomically after the download is verified.
  const tempPath = resolve(outputDir, `.${baseName}.part-${randomUUID()}.${extension}`)
  const onProgress = typeof options.onProgress === 'function' ? options.onProgress : () => {}
  try {
    let bytesWritten = 0
    if (useYtDlp) {
      await downloadWithYtDlp(video, result, tempPath, extension, { ...options, duration: result.duration, onProgress })
      const stat = await (await import('node:fs/promises')).stat(tempPath)
      bytesWritten = stat.size
    } else if (useFfmpeg) {
      await downloadWithFfmpeg(video, audio, tempPath, { ...options, duration: result.duration, source: result.source, onProgress })
      const stat = await (await import('node:fs/promises')).stat(tempPath)
      bytesWritten = stat.size
    } else {
      const downloaded = await downloadHttpMedia(video, tempPath, { ...options, referer: result.source === 'youtube' ? 'https://www.youtube.com/' : '', onProgress })
      bytesWritten = downloaded.bytes
    }
    if (!bytesWritten) throw new DoviaScraperError('File hasil download kosong.', { code: 'EMPTY_DOWNLOAD' })
    // A download is not declared successful until FFprobe confirms both streams.
    const streamValidation = await validateAudioVideoFile(tempPath, options)
    const committed = await commitDownloadedFile(tempPath, outputDir, baseName, extension)
    return {
      ok: true,
      path: committed.path,
      fileName: committed.fileName,
      bytes: bytesWritten,
      formattedSize: bytes(bytesWritten),
      quality: video.quality,
      extension,
      mergedAudio: Boolean(audio) || (useYtDlp && !video.audioAvailable),
      audioVideoVerified: streamValidation.verified,
      streams: streamValidation,
      usedYtDlp: useYtDlp,
      usedFfmpeg: useFfmpeg || (useYtDlp && (!video.audioAvailable || Boolean(audio) || needsFfmpeg(video))),
    }
  } finally {
    // Remove yt-dlp sidecars/fragment files as well as the main temporary MP4
    // after both successful and failed downloads.
    await cleanupDownloadArtifacts(tempPath)
  }
}

/** Download the best available source audio and convert it to MP3 192 kbps. */
export async function downloadAudioMedia(result, selectedMedia, options = {}) {
  if (!result?.ok) throw new DoviaScraperError('Hasil scraping tidak valid.', { code: 'INVALID_RESULT' })
  if (!isAudioDownloadSupported(result)) {
    throw new DoviaScraperError('Audio Downloader hanya tersedia untuk YouTube dan TikTok.', { code: 'AUDIO_PLATFORM_UNSUPPORTED' })
  }
  if (selectedMedia?.mediaType !== 'audio' || selectedMedia?.extension !== 'mp3') {
    throw new DoviaScraperError('Pilihan format audio tidak valid.', { code: 'INVALID_FORMAT' })
  }

  const outputDir = resolve(options.outputDir || resolve(MODULE_DIR, 'downloads'))
  await mkdir(outputDir, { recursive: true })
  const baseName = safeFilePart(options.fileName || result.title || 'audio')
  const tempPath = resolve(outputDir, `.${baseName}.part-${randomUUID()}.mp3`)
  const onProgress = typeof options.onProgress === 'function' ? options.onProgress : () => {}
  let lastNotFound

  try {
    let downloaded = false
    for (const command of ytDlpCandidates(options)) {
      try {
        await runYtDlpDownload(command, result.originalUrl, 'bestaudio/best', tempPath, 'mp3', {
          ...options,
          extractAudio: true,
          duration: result.duration,
          onProgress,
        })
        downloaded = true
        break
      } catch (error) {
        if (error.code === 'YTDLP_NOT_FOUND') {
          lastNotFound = error
          continue
        }
        throw error
      }
    }
    if (!downloaded) {
      throw new DoviaScraperError('yt-dlp tidak ditemukan saat proses download audio. Jalankan setup-ytdlp.bat.', { code: 'YTDLP_NOT_FOUND', cause: lastNotFound })
    }

    const { stat } = await import('node:fs/promises')
    const fileStat = await stat(tempPath)
    if (!fileStat.size) throw new DoviaScraperError('File hasil download kosong.', { code: 'EMPTY_DOWNLOAD' })

    onProgress({ percent: 96, stage: 'validation', message: 'Memvalidasi file MP3...' })
    const audioValidation = await validateAudioFile(tempPath, options)
    const committed = await commitDownloadedFile(tempPath, outputDir, baseName, 'mp3')
    onProgress({ percent: 100, stage: 'complete' })
    return {
      ok: true,
      path: committed.path,
      fileName: committed.fileName,
      bytes: fileStat.size,
      formattedSize: bytes(fileStat.size),
      quality: 'MP3 192 kbps',
      extension: 'mp3',
      audioVerified: audioValidation.verified,
      streams: audioValidation,
      usedYtDlp: true,
      usedFfmpeg: true,
    }
  } finally {
    await cleanupDownloadArtifacts(tempPath)
  }
}

function timestampForFilename(date = new Date()) {
  const pad = (value, length = 2) => String(value).padStart(length, '0')
  return [date.getFullYear(), pad(date.getMonth() + 1), pad(date.getDate()), '-', pad(date.getHours()), pad(date.getMinutes()), pad(date.getSeconds()), '-', pad(date.getMilliseconds(), 3)].join('')
}

async function saveCliLog({ startedAt, videoUrl, stdout: out, stderr: err, exitCode, failure }) {
  const finishedAt = new Date()
  const fileName = `dovia-log-${timestampForFilename(startedAt)}.txt`
  const filePath = resolve(process.cwd(), fileName)
  const durationMs = finishedAt.getTime() - startedAt.getTime()
  const content = [
    'DOVIA MEDIA ENGINE - LOG EKSEKUSI v11',
    '===================================',
    `Mulai       : ${startedAt.toLocaleString()}`,
    `Selesai     : ${finishedAt.toLocaleString()}`,
    `Durasi      : ${durationMs} ms`,
    `Node.js     : ${process.version}`,
    `Platform    : ${process.platform} ${process.arch}`,
    `Folder kerja: ${process.cwd()}`,
    `Folder file : ${MODULE_DIR}`,
    `URL input   : ${videoUrl || '(tidak diberikan)'}`,
    `Exit code   : ${exitCode}`,
    ...(failure ? [`Kesalahan CLI: ${failure}`] : []),
    '', '=== HASIL (STDOUT) ===', out.trimEnd() || '(kosong)', '',
    '=== LOG / ERROR (STDERR) ===', err.trimEnd() || '(kosong)', '', '=== AKHIR LOG ===', '',
  ].join('\n')
  await writeFile(filePath, content, { encoding: 'utf8', flag: 'wx' })
  return filePath
}

function parseCliArgs(args) {
  const parsed = { url: '', mode: 'interactive', formatNumber: null, outputDir: '', help: false }
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]
    if (arg === '--help' || arg === '-h') parsed.help = true
    else if (arg === '--best') parsed.mode = 'best'
    else if (arg === '--list') parsed.mode = 'list'
    else if (arg === '--format') parsed.formatNumber = Number(args[++i])
    else if (arg.startsWith('--format=')) parsed.formatNumber = Number(arg.slice(9))
    else if (arg === '--output' || arg === '-o') parsed.outputDir = args[++i] || ''
    else if (arg.startsWith('--output=')) parsed.outputDir = arg.slice(9)
    else if (!arg.startsWith('-') && !parsed.url) parsed.url = arg
  }
  return parsed
}

function describeMedia(media, number) {
  const size = media.formattedSize || (media.size ? bytes(media.size) : 'ukuran tidak diketahui')
  const audio = media.audioAvailable && media.videoAvailable
    ? 'audio + video'
    : String(media.vcodec || '').toLowerCase().startsWith('vp9') || String(media.vcodec || '').toLowerCase().startsWith('vp09')
      ? 'video VP9 + bestaudio (mux otomatis)'
      : 'video + audio akan dipasangkan saat download'
  const codec = media.codecLabel || media.codecString || media.vcodec || ''
  return `${String(number).padStart(2, ' ')}. ${media.quality || 'source'} | ${media.extension.toUpperCase()} | ${size} | ${audio}${codec ? ` | ${codec}` : ''}`
}

function printHelp(write) {
  write([
    'Dovia Media Engine v12 - Instagram separate audio + MP4 merge',
    '',
    'Pemakaian:',
    '  node aio.js "URL_VIDEO"                 pilih kualitas interaktif',
    '  node aio.js "URL_VIDEO" --best          download kualitas video tertinggi',
    '  node aio.js "URL_VIDEO" --format 3      pilih opsi nomor 3',
    '  node aio.js "URL_VIDEO" --list          tampilkan pilihan saja',
    '  node aio.js "URL_VIDEO" --output DIR   tentukan folder hasil download',
    '',
    'Video: satu pilihan MP4 terbaik ditampilkan per resolusi; TikTok menghindari download_addr ber-watermark.',
    'yt-dlp menangani ekstraksi dan download platform sosial; setiap output divalidasi FFprobe agar memiliki audio + video.' ,
  ].join('\n'))
}

async function runCli() {
  const startedAt = new Date()
  const parsed = parseCliArgs(process.argv.slice(2))
  const stdoutChunks = [], stderrChunks = []
  let exitCode = 0, failure = ''
  const printOut = (value) => { const chunk = `${String(value)}\n`; stdoutChunks.push(chunk); stdout.write(chunk) }
  const printError = (value) => { const chunk = `${String(value)}\n`; stderrChunks.push(chunk); process.stderr.write(chunk) }
  const progress = (label, detail) => {
    const textValue = `\r${label}: ${detail}`
    process.stderr.write(textValue)
  }
  const clearProgress = () => process.stderr.write('\n')

  try {
    if (parsed.help) {
      printHelp(printOut)
    } else if (!parsed.url) {
      printError('Penggunaan: node aio.js "URL_VIDEO" [--best | --format N | --list] [--output DIR]')
      exitCode = 1
    } else {
      printOut('Memeriksa URL dan mencari format media...')
      const result = await doviaDl(parsed.url, {
        logger: (entry) => {
          const details = entry.code ? ` (${entry.code})` : ''
          const metadata = { ...entry }
          delete metadata.level; delete metadata.message; delete metadata.timestamp
          const extra = Object.keys(metadata).length ? ` ${JSON.stringify(metadata)}` : ''
          printError(`[${entry.level}] ${entry.message}${details}${extra}`)
        },
      })
      if (!result.ok) {
        printOut(JSON.stringify(result, null, 2))
        exitCode = 1
      } else {
        const choices = getVideoChoices(result)
        printOut(`\nJudul  : ${result.title}`)
        printOut(`Author : ${result.author || '-'}`)
        printOut(`Durasi : ${result.duration ? `${result.duration} detik` : '-'}`)
        printOut(`Sumber : ${result.service}`)
        if (!choices.length) throw new DoviaScraperError('Tidak ada pilihan format video.', { code: 'NO_VIDEO_FORMATS' })
        printOut('\nPilihan kualitas:')
        choices.forEach((media, index) => printOut(describeMedia(media, index + 1)))

        if (parsed.mode === 'list') {
          printOut('\nMode --list: tidak ada file yang diunduh.')
        } else {
          let chosen = null
          if (parsed.mode === 'best') {
            chosen = choices[0]
            printOut(`\nMemilih kualitas tertinggi: ${chosen.quality}`)
          } else if (parsed.formatNumber != null) {
            if (!Number.isInteger(parsed.formatNumber) || parsed.formatNumber < 1 || parsed.formatNumber > choices.length) {
              throw new DoviaScraperError(`Nomor format harus berada pada rentang 1-${choices.length}.`, { code: 'INVALID_FORMAT_NUMBER' })
            }
            chosen = choices[parsed.formatNumber - 1]
          } else if (stdin.isTTY) {
            const rl = createInterface({ input: stdin, output: stdout })
            try {
              const answer = (await rl.question(`\nPilih kualitas (1-${choices.length}, atau q untuk batal): `)).trim().toLowerCase()
              if (answer === 'q' || answer === 'batal') {
                printOut('Download dibatalkan oleh pengguna.')
              } else {
                const selectedNumber = Number(answer)
                if (!Number.isInteger(selectedNumber) || selectedNumber < 1 || selectedNumber > choices.length) {
                  throw new DoviaScraperError(`Pilihan tidak valid. Masukkan angka 1-${choices.length}.`, { code: 'INVALID_FORMAT_NUMBER' })
                }
                chosen = choices[selectedNumber - 1]
              }
            } finally { rl.close() }
          } else {
            throw new DoviaScraperError('Terminal tidak interaktif. Gunakan --best atau --format N.', { code: 'INTERACTIVE_SELECTION_REQUIRED' })
          }

          if (chosen) {
            printOut(`\nMulai download: ${chosen.quality} (${chosen.extension.toUpperCase()})`)
            const resultDownload = await downloadMedia(result, chosen, {
              outputDir: parsed.outputDir || undefined,
              onProgress: (state) => {
                const detail = state.percent != null
                  ? `${state.percent.toFixed(1)}%${state.received != null ? ` | ${bytes(state.received)}${state.total ? ` / ${bytes(state.total)}` : ''}` : ''}`
                  : state.seconds != null ? `${state.seconds.toFixed(1)}s${state.totalSeconds ? ` / ${state.totalSeconds}s` : ''}${state.speed ? ` | ${state.speed}` : ''}` : ''
                if (detail) progress('Progress', detail)
              },
            })
            clearProgress()
            printOut('DOWNLOAD SELESAI')
            printOut(`File     : ${resultDownload.path}`)
            printOut(`Ukuran   : ${resultDownload.formattedSize}`)
            printOut(`Kualitas : ${resultDownload.quality}`)
            printOut(`Mux audio: ${resultDownload.mergedAudio ? 'Ya' : 'Tidak diperlukan'}`)
            printOut(`Validasi A/V: ${resultDownload.audioVideoVerified ? 'LULUS' : 'GAGAL'}`)
            printOut(`Stream       : video ${resultDownload.streams.videoCodec || '-'} (${resultDownload.streams.videoStreams}), audio ${resultDownload.streams.audioCodec || '-'} (${resultDownload.streams.audioStreams})`)
            printOut(`yt-dlp   : ${resultDownload.usedYtDlp ? 'Digunakan (URL diperbarui saat download)' : 'Tidak digunakan'}`)
            printOut(`FFmpeg   : ${resultDownload.usedFfmpeg ? 'Digunakan' : 'Tidak diperlukan'}`)
          }
        }
      }
    }
  } catch (error) {
    clearProgress()
    failure = error?.stack || error?.message || String(error)
    const code = error?.code || 'SCRAPER_ERROR'
    printError(`[error] ${code}: ${error?.message || error}`)
    exitCode = 1
  }

  try {
    const logPath = await saveCliLog({ startedAt, videoUrl: parsed.url, stdout: stdoutChunks.join(''), stderr: stderrChunks.join(''), exitCode, failure })
    printOut(`\n[INFO] Log tersimpan: ${logPath}`)
  } catch (error) {
    process.stderr.write(`[WARN] Gagal menyimpan file log TXT: ${error?.message || error}\n`)
    exitCode = exitCode || 1
  }
  process.exitCode = exitCode
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runCli().catch((error) => {
    console.error('Kesalahan CLI fatal:', error?.message || error)
    process.exitCode = 1
  })
}
