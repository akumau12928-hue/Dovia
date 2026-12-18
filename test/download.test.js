import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { commitDownloadedFile } from '../aio.js'
import { cleanupDownloadArtifacts } from '../temp-cleanup.js'

async function createTempOutputDir(t) {
  const directory = await mkdtemp(join(tmpdir(), 'dovia-file-commit-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  return directory
}

test('download commit selects the next name without overwriting an existing file', async (t) => {
  const outputDir = await createTempOutputDir(t)
  const existingPath = join(outputDir, 'sample.mp4')
  const tempPath = join(outputDir, '.sample.part-test.mp4')

  await writeFile(existingPath, 'existing file')
  await writeFile(tempPath, 'new download')

  const committed = await commitDownloadedFile(tempPath, outputDir, 'sample', 'mp4')

  assert.equal(committed.fileName, 'sample (1).mp4')
  assert.equal(await readFile(existingPath, 'utf8'), 'existing file')
  assert.equal(await readFile(committed.path, 'utf8'), 'new download')
  await assert.rejects(readFile(tempPath), { code: 'ENOENT' })
})

test('concurrent downloads with the same title receive different final paths', async (t) => {
  const outputDir = await createTempOutputDir(t)
  const firstTempPath = join(outputDir, '.same-title.part-first.mp4')
  const secondTempPath = join(outputDir, '.same-title.part-second.mp4')

  await Promise.all([
    writeFile(firstTempPath, 'first download'),
    writeFile(secondTempPath, 'second download'),
  ])

  const committed = await Promise.all([
    commitDownloadedFile(firstTempPath, outputDir, 'same-title', 'mp4'),
    commitDownloadedFile(secondTempPath, outputDir, 'same-title', 'mp4'),
  ])

  assert.equal(new Set(committed.map((item) => item.path)).size, 2)
  const contents = await Promise.all(committed.map((item) => readFile(item.path, 'utf8')))
  assert.deepEqual(contents.sort(), ['first download', 'second download'])
  assert.deepEqual(committed.map((item) => item.fileName).sort(), ['same-title (1).mp4', 'same-title.mp4'])
  await Promise.all([
    assert.rejects(readFile(firstTempPath), { code: 'ENOENT' }),
    assert.rejects(readFile(secondTempPath), { code: 'ENOENT' }),
  ])
})


test('download cleanup removes yt-dlp sidecars and intermediates for one unique job only', async (t) => {
  const outputDir = await createTempOutputDir(t)
  const uuid = '123e4567-e89b-42d3-a456-426614174000'
  const otherUuid = '123e4567-e89b-42d3-a456-426614174001'
  const tempPath = join(outputDir, `.sample.part-${uuid}.mp4`)
  const audioTempPath = join(outputDir, `.sample-audio.part-${uuid}.mp3`)
  const tempStem = tempPath.slice(0, -'.mp4'.length)
  const audioTempSidecar = `${audioTempPath}.ytdl`
  const relatedArtifacts = [
    tempPath,
    `${tempPath}.part`,
    `${tempPath}.ytdl`,
    `${tempPath}.part-Frag0`,
    `${tempStem}.f137.mp4`,
    `${tempStem}.f140.m4a.part`,
  ]
  const audioArtifacts = [audioTempPath, audioTempSidecar]
  const unrelatedTemp = join(outputDir, `.sample.part-${otherUuid}.mp4`)
  const completedPath = join(outputDir, 'sample.mp4')
  const completedAudioPath = join(outputDir, 'sample-audio.mp3')

  await Promise.all([
    ...relatedArtifacts.map((path) => writeFile(path, 'temporary data')),
    ...audioArtifacts.map((path) => writeFile(path, 'temporary audio data')),
    writeFile(unrelatedTemp, 'another job'),
    writeFile(completedPath, 'completed download'),
    writeFile(completedAudioPath, 'completed audio'),
  ])

  const report = await cleanupDownloadArtifacts(tempPath)
  assert.deepEqual(report, { removed: relatedArtifacts.length, failed: 0 })
  const audioReport = await cleanupDownloadArtifacts(audioTempPath)
  assert.deepEqual(audioReport, { removed: audioArtifacts.length, failed: 0 })

  for (const path of [...relatedArtifacts, ...audioArtifacts]) {
    await assert.rejects(readFile(path), { code: 'ENOENT' })
  }
  assert.equal(await readFile(unrelatedTemp, 'utf8'), 'another job')
  assert.equal(await readFile(completedPath, 'utf8'), 'completed download')
  assert.equal(await readFile(completedAudioPath, 'utf8'), 'completed audio')
})
