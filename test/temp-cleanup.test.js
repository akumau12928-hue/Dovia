import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readFile, rm, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { cleanupStaleTemporaryFiles } from '../temp-cleanup.js'

const UUID = '123e4567-e89b-42d3-a456-426614174000'

async function createTempDir(t) {
  const directory = await mkdtemp(join(tmpdir(), 'dovia-temp-cleanup-test-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  return directory
}

async function setFileAge(filePath, ageMs) {
  const oldTime = new Date(Date.now() - ageMs)
  await utimes(filePath, oldTime, oldTime)
}

test('stale Dovia partial downloads and yt-dlp sidecars are removed', async (t) => {
  const directory = await createTempDir(t)
  const staleFiles = [
    `.video.part-${UUID}.mp4`,
    `.video.part-${UUID}.mp4.part`,
    `.video.part-${UUID}.mp4.ytdl`,
    `.video.part-${UUID}.mp4.part-Frag0`,
    `.video.part-${UUID}.f137.mp4`,
    `.audio.part-${UUID}.mp3`,
    `.audio.part-${UUID}.mp3.ytdl`,
  ]

  for (const name of staleFiles) {
    const path = join(directory, name)
    await writeFile(path, 'stale temporary data')
    await setFileAge(path, 5_000)
  }

  const report = await cleanupStaleTemporaryFiles(directory, { maxAgeMs: 1_000 })
  assert.deepEqual(report, { scanned: 7, removed: 7, skipped: 0, failed: 0 })

  for (const name of staleFiles) {
    await assert.rejects(readFile(join(directory, name)), { code: 'ENOENT' })
  }
})

test('cleanup preserves fresh temporary files, completed downloads, and unrelated files', async (t) => {
  const directory = await createTempDir(t)
  const freshTemp = join(directory, `.fresh.part-${UUID}.mp4`)
  const completed = join(directory, 'completed-video.mp4')
  const unrelated = join(directory, '.not-a-dovia-temp.mp4')
  const malformed = join(directory, '.video.part-not-a-uuid.mp4')
  const directoryWithTempLikeName = join(directory, `.folder.part-${UUID}.mp4`)

  await Promise.all([
    writeFile(freshTemp, 'still active'),
    writeFile(completed, 'user download'),
    writeFile(unrelated, 'unrelated'),
    writeFile(malformed, 'malformed temp name'),
    mkdir(directoryWithTempLikeName),
  ])
  await setFileAge(completed, 10_000)
  await setFileAge(unrelated, 10_000)
  await setFileAge(malformed, 10_000)

  const report = await cleanupStaleTemporaryFiles(directory, { maxAgeMs: 1_000 })
  assert.deepEqual(report, { scanned: 1, removed: 0, skipped: 1, failed: 0 })

  for (const path of [freshTemp, completed, unrelated, malformed]) {
    await readFile(path)
  }
})

test('cleanup safely handles a downloads directory that does not exist yet', async () => {
  const missingDirectory = join(tmpdir(), `dovia-missing-${UUID}`)
  const report = await cleanupStaleTemporaryFiles(missingDirectory)
  assert.deepEqual(report, { scanned: 0, removed: 0, skipped: 0, failed: 0 })
})
