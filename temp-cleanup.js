import { readdir, lstat, rm } from 'node:fs/promises'
import { basename, dirname, extname, resolve } from 'node:path'

const UUID_PATTERN = '[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}'
const DOVIA_IMAGE_DIR_PATTERN = new RegExp(`^\\.dovia-images-${UUID_PATTERN}$`, 'i')
const DOVIA_TEMP_FILE_PATTERN = new RegExp(
  `^\\..+\\.part-${UUID_PATTERN}(?:\\.(?:mp4|mp3)(?:\\.(?:part|ytdl|part-Frag\\d+))?|\\.f\\d+\\.(?:mp4|m4a|webm|opus)(?:\\.(?:part|ytdl))?)$`,
  'i',
)

function isDoviaTemporaryArtifact(fileName) {
  return DOVIA_TEMP_FILE_PATTERN.test(fileName)
}

/**
 * Remove every artifact produced for one unique Dovia download path.
 * This includes yt-dlp sidecars and format/fragment intermediates.
 */
export async function cleanupDownloadArtifacts(tempPath) {
  const absoluteTempPath = resolve(tempPath)
  const tempFileName = basename(absoluteTempPath)
  if (!isDoviaTemporaryArtifact(tempFileName)) return { removed: 0, failed: 0 }

  const outputDir = dirname(absoluteTempPath)
  const extension = extname(tempFileName)
  const tempStem = extension ? tempFileName.slice(0, -extension.length) : tempFileName
  let entries

  try {
    entries = await readdir(outputDir, { withFileTypes: true })
  } catch (error) {
    if (error?.code === 'ENOENT') return { removed: 0, failed: 0 }
    return { removed: 0, failed: 1 }
  }

  let removed = 0
  let failed = 0
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.startsWith(`${tempStem}.`) || !isDoviaTemporaryArtifact(entry.name)) continue
    try {
      await rm(resolve(outputDir, entry.name), { force: true, maxRetries: 6, retryDelay: 250 })
      removed += 1
    } catch (error) {
      if (error?.code !== 'ENOENT') failed += 1
    }
  }

  return { removed, failed }
}

/**
 * Remove only old temporary files created by Dovia's download pipeline.
 * Completed user-facing MP4/MP3 files and unrelated files are never touched.
 */
export async function cleanupStaleTemporaryFiles(directory, { maxAgeMs = 24 * 60 * 60 * 1000, now = Date.now() } = {}) {
  const outputDir = resolve(directory)
  const ageLimitMs = Number.isFinite(maxAgeMs) ? Math.max(0, maxAgeMs) : 24 * 60 * 60 * 1000
  let entries

  try {
    entries = await readdir(outputDir, { withFileTypes: true })
  } catch (error) {
    if (error?.code === 'ENOENT') {
      return { scanned: 0, removed: 0, skipped: 0, failed: 0 }
    }
    throw error
  }

  let scanned = 0
  let removed = 0
  let skipped = 0
  let failed = 0

  for (const entry of entries) {
    const isImageJobDirectory = entry.isDirectory() && DOVIA_IMAGE_DIR_PATTERN.test(entry.name)
    const isPartialDownload = entry.isFile() && isDoviaTemporaryArtifact(entry.name)
    if (!isImageJobDirectory && !isPartialDownload) continue
    scanned += 1

    const artifactPath = resolve(outputDir, entry.name)
    try {
      const artifactStat = await lstat(artifactPath)
      const expectedType = isImageJobDirectory ? artifactStat.isDirectory() : artifactStat.isFile()
      if (!expectedType || now - artifactStat.mtimeMs < ageLimitMs) {
        skipped += 1
        continue
      }

      await rm(artifactPath, { recursive: isImageJobDirectory, force: true, maxRetries: 8, retryDelay: 250 })
      removed += 1
    } catch (error) {
      if (error?.code === 'ENOENT') continue
      failed += 1
    }
  }

  return { scanned, removed, skipped, failed }
}
