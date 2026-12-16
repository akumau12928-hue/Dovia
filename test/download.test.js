import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { commitDownloadedFile } from '../aio.js'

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
