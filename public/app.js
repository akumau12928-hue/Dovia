import { getPollingRetryDelay, isPollingRetryableError, isActiveJob } from './polling.js'

const $ = (selector) => document.querySelector(selector)
const state = {
  health: null,
  accessKey: sessionStorage.getItem('doviaAccessKey') || '',
  inspection: null,
  job: null,
  pollTimer: null,
  pollGeneration: 0,
  pollFailures: 0,
  pollController: null,
  isInspecting: false,
  isStartingDownload: false,
  isCancelling: false,
  autoDownloadJobId: null,
  isAutoDownloading: false,
  deliveryTimer: null,
  closeDialogTimer: null,
}

const el = {
  apiStatus: $('#apiStatus'), apiStatusText: $('#apiStatusText'), versionLabel: $('#versionLabel'),
  inspectForm: $('#inspectForm'), videoUrl: $('#videoUrl'), inspectButton: $('#inspectButton'), pasteButton: $('#pasteButton'),
  notice: $('#notice'), accessCard: $('#accessCard'), accessForm: $('#accessForm'), accessKey: $('#accessKey'),
  resultCard: $('#resultCard'), platformBadge: $('#platformBadge'), thumbnail: $('#thumbnail'), thumbnailFallback: $('#thumbnailFallback'),
  durationChip: $('#durationChip'), videoTitle: $('#videoTitle'), videoAuthor: $('#videoAuthor'), videoDuration: $('#videoDuration'),
  formatList: $('#formatList'), imageSection: $('#imageSection'), imageCountLabel: $('#imageCountLabel'),
  imageGrid: $('#imageGrid'), downloadZipButton: $('#downloadZipButton'), resultKicker: $('#resultKicker'),
  resultHeading: $('#resultHeading'), mediaFormat: $('#mediaFormat'), resetButton: $('#resetButton'),
  downloadDialog: $('#downloadDialog'), jobHeading: $('#jobHeading'), jobStatus: $('#jobStatus'), jobMessage: $('#jobMessage'),
  progressTrack: $('#progressTrack'), progressFill: $('#progressFill'), progressPercent: $('#progressPercent'), progressDetails: $('#progressDetails'),
  cancelButton: $('#cancelButton'), closeDialogButton: $('#closeDialogButton'), jobFootnote: $('#jobFootnote'),
}

function showNotice(message, kind = 'info') {
  el.notice.textContent = message
  el.notice.className = `notice ${kind}`
  el.notice.hidden = false
}

function hideNotice() {
  el.notice.hidden = true
  el.notice.textContent = ''
}

function updatePasteButton() {
  const hasUrl = Boolean(el.videoUrl.value.trim())
  el.pasteButton.textContent = hasUrl ? '×' : 'Tempel'
  el.pasteButton.title = hasUrl ? 'Hapus tautan' : 'Tempel dari clipboard'
  el.pasteButton.setAttribute('aria-label', hasUrl ? 'Hapus tautan' : 'Tempel dari clipboard')
  el.pasteButton.classList.toggle('clear-button', hasUrl)
}

function setApiStatus(kind, label) {
  el.apiStatus.classList.remove('online', 'offline')
  if (kind) el.apiStatus.classList.add(kind)
  el.apiStatusText.textContent = label
}

function setButtonLoading(button, loading, loadingText = 'Memproses...') {
  if (!button.dataset.originalHtml) button.dataset.originalHtml = button.innerHTML
  button.disabled = loading
  button.innerHTML = loading
    ? `<span class="spinner" aria-hidden="true"></span><span>${loadingText}</span>`
    : button.dataset.originalHtml
}

async function apiRequest(path, options = {}) {
  const headers = new Headers(options.headers || {})
  if (state.accessKey) headers.set('x-dovia-key', state.accessKey)
  if (options.body && !headers.has('content-type')) headers.set('content-type', 'application/json')
  const response = await fetch(path, { ...options, headers, cache: 'no-store' })
  const contentType = response.headers.get('content-type') || ''
  const payload = contentType.includes('application/json') ? await response.json() : null
  if (!response.ok) {
    const error = payload?.error || {}
    const err = new Error(error.message || `Permintaan gagal (${response.status}).`)
    err.code = error.code || 'REQUEST_FAILED'
    err.status = response.status
    throw err
  }
  return payload
}

function formatDuration(seconds) {
  const value = Number(seconds)
  if (!Number.isFinite(value) || value <= 0) return 'Durasi tidak tersedia'
  const total = Math.floor(value)
  const hours = Math.floor(total / 3600)
  const minutes = Math.floor((total % 3600) / 60)
  const secs = total % 60
  return hours ? `${hours}:${String(minutes).padStart(2, '0')}:${String(secs).padStart(2, '0')}` : `${minutes}:${String(secs).padStart(2, '0')}`
}

function platformName(platform) {
  return ({ youtube: 'YouTube', tiktok: 'TikTok', instagram: 'Instagram' })[platform] || 'Media'
}

function setDownloadActionsDisabled(disabled) {
  el.formatList.querySelectorAll('button').forEach((button) => { button.disabled = disabled })
  el.imageGrid.querySelectorAll('button').forEach((button) => { button.disabled = disabled })
  if (!el.downloadZipButton.hidden) el.downloadZipButton.disabled = disabled
}

function createQualityAction({ label, format, variant, disabledReason = '' }) {
  const button = document.createElement('button')
  button.type = 'button'
  button.className = `quality-action ${variant}`
  button.disabled = !format
  button.textContent = label
  button.setAttribute('aria-label', format ? label : `${label}, tidak tersedia`)
  if (disabledReason) button.title = disabledReason
  if (format) button.addEventListener('click', () => startDownload(format, button))
  return button
}

function renderFormats(formats) {
  el.formatList.replaceChildren()
  const ordered = Array.isArray(formats) ? formats : []
  const bestFormat = ordered[0] || null
  // Prefer the second-best available format for a standard download.
  // If the source exposes only one MP4 format, keep Download usable by
  // falling back to that same available format instead of disabling it.
  const standardFormat = ordered[1] || bestFormat
  const standardFallback = ordered.length === 1

  const actions = [
    createQualityAction({
      label: 'Download',
      format: standardFormat,
      variant: 'standard',
      disabledReason: standardFallback
        ? 'Hanya satu kualitas tersedia; Download dan Download HD akan memakai kualitas yang sama.'
        : '',
    }),
    createQualityAction({
      label: 'Download HD',
      format: bestFormat,
      variant: 'hd',
    }),
  ]

  // Audio is available only after Inspect confirms a YouTube or TikTok link.
  // Instagram video downloads keep the existing two-button layout unchanged.
  if (state.inspection?.audioAvailable && ['youtube', 'tiktok'].includes(state.inspection.platform)) {
    const audioButton = document.createElement('button')
    audioButton.type = 'button'
    audioButton.className = 'quality-action audio'
    audioButton.textContent = 'Download Audio'
    audioButton.setAttribute('aria-label', 'Download Audio MP3')
    audioButton.addEventListener('click', () => startDownload({ formatIndex: 1 }, audioButton, 'audio'))
    actions.push(audioButton)
  }

  el.formatList.append(...actions)
}

function renderImageGallery(images) {
  el.imageGrid.replaceChildren()
  const items = Array.isArray(images) ? images : []
  el.imageCountLabel.textContent = `${items.length} gambar ditemukan`
  el.downloadZipButton.hidden = items.length < 2
  el.downloadZipButton.disabled = false

  for (const image of items) {
    const card = document.createElement('article')
    card.className = 'image-item'
    const preview = document.createElement('div')
    preview.className = 'image-preview'
    if (image.previewUrl) {
      const img = document.createElement('img')
      img.src = image.previewUrl
      img.alt = `Preview gambar ${image.index + 1}`
      img.loading = 'lazy'
      img.referrerPolicy = 'no-referrer'
      img.addEventListener('error', () => {
        img.remove()
        preview.classList.add('image-preview-fallback')
        preview.textContent = 'Preview tidak tersedia'
      }, { once: true })
      preview.append(img)
    } else {
      preview.classList.add('image-preview-fallback')
      preview.textContent = 'Preview tidak tersedia'
    }

    const details = document.createElement('div')
    details.className = 'image-item-details'
    const label = document.createElement('strong')
    label.textContent = `Gambar ${image.index + 1}`
    const metadata = document.createElement('span')
    const dimensions = image.width && image.height ? `${image.width} × ${image.height}` : 'Resolusi tidak tersedia'
    metadata.textContent = `${String(image.extension || 'jpg').toUpperCase()} · ${dimensions}`
    details.append(label, metadata)

    const button = document.createElement('button')
    button.type = 'button'
    button.className = 'image-download-button'
    button.textContent = 'Download'
    button.addEventListener('click', () => startImageDownload({ imageIndex: image.index }, button))
    card.append(preview, details, button)
    el.imageGrid.append(card)
  }
}

function renderInspection(data) {
  state.inspection = data
  state.autoDownloadJobId = null
  state.isAutoDownloading = false
  state.job = null
  el.resultCard.hidden = false
  el.platformBadge.textContent = platformName(data.platform)
  el.videoTitle.textContent = data.title || 'Tanpa judul'
  el.videoAuthor.textContent = data.author || 'Informasi kreator tidak tersedia'

  const isImage = data.mediaType === 'image'
  const duration = formatDuration(data.duration)
  el.resultKicker.textContent = isImage ? 'GAMBAR DITEMUKAN' : 'MEDIA DITEMUKAN'
  el.resultHeading.textContent = isImage ? 'Pilih gambar untuk diunduh' : 'Pilih kualitas'
  el.mediaFormat.textContent = isImage ? `${data.imageCount || data.images?.length || 0} gambar` : 'MP4'
  el.videoDuration.textContent = isImage ? 'Gambar original' : duration
  if (!isImage && data.duration) {
    el.durationChip.textContent = duration
    el.durationChip.hidden = false
  } else {
    el.durationChip.hidden = true
  }
  if (data.thumbnail) {
    el.thumbnail.src = data.thumbnail
    el.thumbnail.referrerPolicy = 'no-referrer'
    el.thumbnail.hidden = false
    el.thumbnailFallback.hidden = true
  } else {
    el.thumbnail.removeAttribute('src')
    el.thumbnail.hidden = true
    el.thumbnailFallback.hidden = false
  }

  el.formatList.hidden = isImage
  el.imageSection.hidden = !isImage
  if (isImage) {
    el.formatList.replaceChildren()
    renderImageGallery(data.images)
  } else {
    el.imageGrid.replaceChildren()
    el.downloadZipButton.hidden = true
    renderFormats(data.formats || [])
  }
  hideNotice()
  el.resultCard.scrollIntoView({ behavior: 'smooth', block: 'nearest' })
}

function clearJobPolling() {
  if (state.pollTimer) clearTimeout(state.pollTimer)
  state.pollTimer = null
  if (state.pollController) {
    state.pollController.abort()
    state.pollController = null
  }
  // Invalidate any in-flight request so an old response cannot overwrite a newer job.
  state.pollGeneration += 1
}

function scheduleJobPoll(jobId, delay, generation = state.pollGeneration) {
  if (generation !== state.pollGeneration || state.job?.id !== jobId) return
  if (state.pollTimer) clearTimeout(state.pollTimer)
  state.pollTimer = setTimeout(() => {
    state.pollTimer = null
    if (generation !== state.pollGeneration || state.job?.id !== jobId) return
    void pollJob(jobId)
  }, delay)
}

function clearDownloadTimers() {
  if (state.deliveryTimer) clearTimeout(state.deliveryTimer)
  if (state.closeDialogTimer) clearTimeout(state.closeDialogTimer)
  state.deliveryTimer = null
  state.closeDialogTimer = null
}

function openDownloadDialog() {
  if (el.downloadDialog.open) return
  if (typeof el.downloadDialog.showModal === 'function') el.downloadDialog.showModal()
  else el.downloadDialog.setAttribute('open', '')
}

function closeDownloadDialog() {
  clearDownloadTimers()
  if (el.downloadDialog.open && typeof el.downloadDialog.close === 'function') el.downloadDialog.close()
  else el.downloadDialog.removeAttribute('open')
}

function scheduleDialogClose(delay = 500) {
  if (state.closeDialogTimer) clearTimeout(state.closeDialogTimer)
  state.closeDialogTimer = setTimeout(closeDownloadDialog, delay)
}

function jobStatusLabel(status) {
  return ({ queued: 'Dalam antrean', running: 'Sedang diproses', completed: 'Selesai', failed: 'Gagal', cancelled: 'Dibatalkan' })[status] || 'Memproses'
}

function renderJob(job) {
  state.job = job
  const isAudio = job.mediaType === 'audio'
  const isImage = job.mediaType === 'image'
  const mediaLabel = isImage ? 'gambar' : isAudio ? 'audio' : 'video'
  const fileLabel = isImage ? (job.downloadTarget === 'zip' ? 'ZIP' : 'gambar') : isAudio ? 'MP3' : 'MP4'
  openDownloadDialog()
  el.jobHeading.textContent = job.status === 'completed' ? `Mengirim ${mediaLabel} ke browser` : job.status === 'failed' ? 'Download gagal' : job.status === 'cancelled' ? 'Download dibatalkan' : `Download ${mediaLabel} sedang berjalan`
  el.jobStatus.textContent = jobStatusLabel(job.status)
  el.jobStatus.className = `job-status ${job.status}`
  el.jobMessage.textContent = job.error?.message || (job.status === 'completed' ? `Menyiapkan ${fileLabel} untuk unduhan browser...` : job.message || `Memproses ${mediaLabel}...`)
  const percent = Math.max(0, Math.min(100, Number(job.progress) || 0))
  el.progressFill.style.width = `${percent}%`
  el.progressTrack.setAttribute('aria-valuenow', String(Math.round(percent)))
  el.progressPercent.textContent = `${Math.round(percent)}%`
  const details = [job.speed, job.eta ? `Sisa ${job.eta}` : ''].filter(Boolean)
  el.progressDetails.textContent = details.join(' · ') || (job.status === 'queued' ? 'Menunggu proses dimulai' : 'Memproses di server')
  const active = ['queued', 'running'].includes(job.status)
  el.cancelButton.hidden = !active
  el.cancelButton.disabled = false
  el.closeDialogButton.hidden = active || job.status === 'completed'
  setDownloadActionsDisabled(active)

  if (job.status === 'completed') {
    el.progressFill.style.width = '100%'
    el.progressTrack.setAttribute('aria-valuenow', '100')
    el.progressPercent.textContent = '100%'
    el.jobFootnote.textContent = `${mediaLabel[0].toUpperCase()}${mediaLabel.slice(1)} sudah siap. Mengirim ${fileLabel} ke unduhan browser...`
    void startAutomaticDownload(job)
  } else if (job.status === 'failed') {
    el.jobFootnote.textContent = `Kode error: ${job.error?.code || 'DOWNLOAD_FAILED'}. Kamu bisa menutup popup dan mencoba lagi.`
  } else if (job.status === 'cancelled') {
    el.jobFootnote.textContent = 'Download dibatalkan.'
    scheduleDialogClose(900)
  } else {
    el.jobFootnote.textContent = 'Jangan tutup halaman selama download berlangsung.'
  }
}

function imageFileTokenBody(job) {
  if (job.downloadTarget === 'zip') return { archive: true }
  return { imageIndex: Number.isInteger(job.requestedImageIndex) ? job.requestedImageIndex : 0 }
}

async function waitForFileDelivery(jobId, mediaType = 'video', fileLabelOverride = '') {
  const fileLabel = fileLabelOverride || (mediaType === 'audio' ? 'MP3' : mediaType === 'image' ? 'gambar' : 'MP4')
  const deadline = Date.now() + 5 * 60_000
  while (Date.now() < deadline) {
    await new Promise((resolve) => { state.deliveryTimer = setTimeout(resolve, 650) })
    state.deliveryTimer = null
    const latest = await apiRequest(`/api/jobs/${encodeURIComponent(jobId)}`)
    if (latest.downloadServed) {
      el.jobMessage.textContent = `File ${fileLabel} berhasil dikirim ke browser.`
      el.jobFootnote.textContent = 'Selesai. Periksa unduhan browser atau folder Download perangkat.'
      scheduleDialogClose(650)
      return
    }
  }
  el.jobMessage.textContent = 'File sudah disiapkan. Periksa daftar unduhan browser.'
  el.jobFootnote.textContent = 'Browser belum mengonfirmasi transfer. Popup akan ditutup, tetapi proses unduhan mungkin masih berjalan.'
  scheduleDialogClose(1800)
}

async function startAutomaticDownload(job) {
  if (!job?.id || state.autoDownloadJobId === job.id || state.isAutoDownloading) return
  state.autoDownloadJobId = job.id
  state.isAutoDownloading = true
  const fileLabel = job.mediaType === 'audio' ? 'MP3' : job.mediaType === 'image' ? (job.downloadTarget === 'zip' ? 'ZIP' : 'gambar') : 'MP4'
  el.jobFootnote.textContent = `Menyiapkan file ${fileLabel} untuk browser...`

  try {
    const tokenBody = job.mediaType === 'image' ? imageFileTokenBody(job) : {}
    const result = await apiRequest(`/api/jobs/${encodeURIComponent(job.id)}/file-token`, {
      method: 'POST', body: JSON.stringify(tokenBody),
    })
    // Navigate to an attachment endpoint. The server responds with the right
    // media MIME type and Content-Disposition so the browser saves the file.
    // The endpoint URL is never used as a filename or as a text file.
    window.location.assign(new URL(result.url, window.location.href).href)
    el.jobMessage.textContent = `Unduhan ${fileLabel} sedang dikirim ke browser.`
    el.jobFootnote.textContent = 'Browser akan menampilkan unduhan sesuai tampilan bawaan perangkat.'
    void waitForFileDelivery(job.id, job.mediaType, fileLabel).catch((error) => {
      el.jobFootnote.textContent = `File sudah disiapkan. Periksa unduhan browser. (${error.message})`
      scheduleDialogClose(1800)
    })
  } catch (error) {
    state.autoDownloadJobId = null
    el.jobMessage.textContent = 'File selesai diproses, tetapi unduhan otomatis gagal dimulai.'
    el.jobFootnote.textContent = error.message
    el.closeDialogButton.hidden = false
    showNotice(`File selesai diproses, tetapi browser belum memulai unduhan. ${error.message}`, 'error')
  } finally {
    state.isAutoDownloading = false
  }
}

async function pollJob(jobId) {
  clearJobPolling()
  const generation = state.pollGeneration
  const controller = new AbortController()
  state.pollController = controller
  const timeoutId = setTimeout(() => {
    controller.abort(new DOMException('Permintaan status melewati batas waktu.', 'TimeoutError'))
  }, 10_000)

  try {
    const job = await apiRequest(`/api/jobs/${encodeURIComponent(jobId)}`, { signal: controller.signal })
    if (generation !== state.pollGeneration || state.job?.id !== jobId) return

    state.pollFailures = 0
    renderJob(job)
    if (isActiveJob(job)) scheduleJobPoll(jobId, 1100, generation)
  } catch (error) {
    if (generation !== state.pollGeneration || state.job?.id !== jobId) return

    if (isPollingRetryableError(error)) {
      const delay = getPollingRetryDelay(state.pollFailures)
      state.pollFailures += 1
      el.progressDetails.textContent = `Koneksi terganggu · mencoba lagi dalam ${Math.ceil(delay / 1000)} dtk`
      el.jobFootnote.textContent = 'Koneksi ke server terganggu sementara. Download mungkin tetap berjalan di server; Dovia akan mencoba memperbarui status secara otomatis.'
      scheduleJobPoll(jobId, delay, generation)
      return
    }

    state.pollFailures = 0
    el.jobHeading.textContent = 'Status download tidak tersedia'
    el.jobStatus.textContent = 'Tidak tersinkron'
    el.jobStatus.className = 'job-status queued'
    el.jobMessage.textContent = 'Dovia tidak dapat mengambil status terbaru. Proses download mungkin masih berjalan di server.'
    el.progressDetails.textContent = 'Status belum dapat diperbarui'
    el.jobFootnote.textContent = `Pembaruan status dihentikan: ${error.message}`
    el.cancelButton.hidden = true
    el.closeDialogButton.hidden = false
    showNotice(`Status download tidak dapat diperbarui. ${error.message}`, 'error')
  } finally {
    clearTimeout(timeoutId)
    if (state.pollController === controller) state.pollController = null
  }
}

async function checkServer() {
  try {
    const health = await apiRequest('/api/health')
    state.health = health
    setApiStatus('online', health.requiresAccessKey ? 'Server online · akses terbatas' : 'Server online')
    el.versionLabel.textContent = `Web v${health.version || '1.4.0'}`
    el.accessCard.hidden = !health.requiresAccessKey
    if (health.requiresAccessKey && !state.accessKey) {
      el.accessCard.hidden = false
      showNotice('Server memerlukan access key sebelum link dapat diperiksa.', 'info')
    }
    return health
  } catch {
    setApiStatus('offline', 'Server tidak terhubung')
    showNotice('API Dovia belum terhubung. Pastikan server.js sedang berjalan, lalu muat ulang halaman.', 'error')
    return null
  }
}

async function startDownload(format, button, mediaType = 'video', imageTarget = null) {
  if (!state.inspection || state.isStartingDownload || !format) return
  state.isStartingDownload = true
  setButtonLoading(button, true, 'Menyiapkan...')
  setDownloadActionsDisabled(true)
  hideNotice()

  try {
    const result = await apiRequest('/api/download', {
      method: 'POST',
      body: JSON.stringify({
        inspectId: state.inspection.inspectId,
        mediaType,
        ...(mediaType === 'video' ? { formatIndex: format.formatIndex } : {}),
        ...(mediaType === 'image' ? imageTarget : {}),
      }),
    })
    state.pollFailures = 0
    state.autoDownloadJobId = null
    renderJob(result)
    pollJob(result.id)
  } catch (error) {
    showNotice(error.message, 'error')
    setDownloadActionsDisabled(false)
  } finally {
    state.isStartingDownload = false
    if (button.isConnected) setButtonLoading(button, false)
    if (['queued', 'running'].includes(state.job?.status)) setDownloadActionsDisabled(true)
  }
}

async function deliverImageFromCompletedJob(job, target, button) {
  if (state.isStartingDownload || !job?.id || job.status !== 'completed') return
  state.isStartingDownload = true
  setButtonLoading(button, true, 'Menyiapkan...')
  try {
    const body = target.archive ? { archive: true } : { imageIndex: target.imageIndex }
    const result = await apiRequest(`/api/jobs/${encodeURIComponent(job.id)}/file-token`, {
      method: 'POST', body: JSON.stringify(body),
    })
    window.location.assign(new URL(result.url, window.location.href).href)
  } catch (error) {
    showNotice(error.message, 'error')
  } finally {
    state.isStartingDownload = false
    if (button.isConnected) setButtonLoading(button, false)
  }
}

function startImageDownload(target, button) {
  if (!state.inspection || state.inspection.mediaType !== 'image') return
  if (state.job?.mediaType === 'image' && state.job.status === 'completed') {
    void deliverImageFromCompletedJob(state.job, target, button)
    return
  }
  if (['queued', 'running'].includes(state.job?.status)) return
  void startDownload({}, button, 'image', target.archive ? { archive: true } : { imageIndex: target.imageIndex })
}

el.inspectForm.addEventListener('submit', async (event) => {
  event.preventDefault()
  const url = el.videoUrl.value.trim()
  if (!url) {
    showNotice('Tempel tautan media terlebih dahulu.', 'error')
    el.videoUrl.focus()
    return
  }
  if (state.isInspecting) return
  state.isInspecting = true
  setButtonLoading(el.inspectButton, true, 'Memeriksa...')
  hideNotice()
  el.resultCard.hidden = true
  el.imageSection.hidden = true
  el.imageGrid.replaceChildren()
  closeDownloadDialog()
  state.inspection = null
  state.job = null
  state.autoDownloadJobId = null
  clearJobPolling()
  clearDownloadTimers()
  try {
    const data = await apiRequest('/api/inspect', { method: 'POST', body: JSON.stringify({ url }) })
    renderInspection(data)
  } catch (error) {
    if (error.code === 'ACCESS_KEY_REQUIRED') el.accessCard.hidden = false
    showNotice(error.message, 'error')
  } finally {
    state.isInspecting = false
    setButtonLoading(el.inspectButton, false)
  }
})

el.cancelButton.addEventListener('click', async () => {
  if (!state.job?.id || state.isCancelling) return
  const jobId = state.job.id
  clearJobPolling()
  state.isCancelling = true
  el.cancelButton.disabled = true
  el.cancelButton.textContent = 'Membatalkan...'
  try {
    const job = await apiRequest(`/api/jobs/${encodeURIComponent(jobId)}`, { method: 'DELETE' })
    if (state.job?.id !== jobId) return
    renderJob(job)
    if (isActiveJob(job)) scheduleJobPoll(job.id, 800)
    else clearJobPolling()
  } catch (error) {
    if (state.job?.id === jobId) {
      showNotice(error.message, 'error')
      if (isActiveJob(state.job)) scheduleJobPoll(jobId, 1100)
    }
  } finally {
    state.isCancelling = false
    el.cancelButton.disabled = false
    el.cancelButton.textContent = 'Batalkan'
  }
})

el.videoUrl.addEventListener('input', updatePasteButton)

el.resetButton.addEventListener('click', () => {
  state.inspection = null
  state.job = null
  state.autoDownloadJobId = null
  clearJobPolling()
  el.resultCard.hidden = true
  el.imageSection.hidden = true
  el.imageGrid.replaceChildren()
  closeDownloadDialog()
  el.videoUrl.value = ''
  updatePasteButton()
  hideNotice()
  el.videoUrl.focus()
})

el.closeDialogButton.addEventListener('click', closeDownloadDialog)
el.downloadZipButton.addEventListener('click', () => startImageDownload({ archive: true }, el.downloadZipButton))

el.downloadDialog.addEventListener('cancel', (event) => {
  if (['queued', 'running'].includes(state.job?.status)) event.preventDefault()
})

el.pasteButton.addEventListener('click', async () => {
  if (el.videoUrl.value.trim()) {
    el.videoUrl.value = ''
    updatePasteButton()
    hideNotice()
    el.videoUrl.focus()
    return
  }

  // Keep readText() directly inside the click gesture so Chromium can show its
  // native clipboard permission prompt when the page is a secure context.
  if (!window.isSecureContext || !navigator.clipboard?.readText) {
    el.videoUrl.focus()
    const message = !window.isSecureContext
      ? 'Akses clipboard otomatis membutuhkan HTTPS atau localhost. Saat Dovia dibuka lewat IP lokal HTTP di Android, browser memblokir izin clipboard. Untuk sekarang, tekan dan tahan kolom tautan lalu pilih Tempel.'
      : 'Browser ini tidak menyediakan akses clipboard otomatis. Tekan dan tahan kolom tautan lalu pilih Tempel.'
    showNotice(message, 'info')
    return
  }

  try {
    const text = await navigator.clipboard.readText()
    if (text) {
      el.videoUrl.value = text.trim()
      updatePasteButton()
      el.videoUrl.focus()
      hideNotice()
    } else {
      el.videoUrl.focus()
      showNotice('Clipboard tidak berisi teks. Salin tautan media terlebih dahulu.', 'info')
    }
  } catch (error) {
    el.videoUrl.focus()
    const message = error?.name === 'NotAllowedError'
      ? 'Izin clipboard tidak diberikan oleh browser. Ketuk kolom tautan, lalu tekan dan tahan untuk memilih Tempel.'
      : 'Clipboard tidak dapat dibaca. Ketuk kolom tautan, lalu tekan dan tahan untuk memilih Tempel.'
    showNotice(message, 'info')
  }
})

el.accessForm.addEventListener('submit', (event) => {
  event.preventDefault()
  const value = el.accessKey.value.trim()
  if (value.length < 24) {
    showNotice('Access key minimal 24 karakter.', 'error')
    return
  }
  state.accessKey = value
  sessionStorage.setItem('doviaAccessKey', value)
  el.accessKey.value = ''
  el.accessCard.hidden = true
  showNotice('Access key disimpan sementara di tab ini. Coba periksa URL lagi.', 'success')
})

updatePasteButton()

el.thumbnail.addEventListener('error', () => {
  el.thumbnail.hidden = true
  el.thumbnailFallback.hidden = false
})

checkServer()
