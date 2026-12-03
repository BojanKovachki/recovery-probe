import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import {
  mkdir,
  mkdtemp,
  open,
  readFile,
  realpath,
  rm,
  writeFile,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { renameRetrying } from '../../dist/core/rename.mjs'
import { writeAtomically } from '../../dist/reports/folder.mjs'

/** A temporary folder, removed after the test. */
async function folder(t) {
  const root = await realpath(
    await mkdtemp(join(tmpdir(), 'recovery-probe-rename-')),
  )
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5 }))
  return root
}

/** Holds `file` open for a moment, as a virus scanner does; Windows refuses some renames meanwhile. */
async function holdBriefly(file) {
  const held = await open(file, 'r')
  setTimeout(() => void held.close(), 250)
}

test('a rename waits out a file held open in the folder being renamed', async (t) => {
  const root = await folder(t)
  await mkdir(join(root, 'next'))
  await writeFile(join(root, 'next', 'report.json'), '{}')
  await holdBriefly(join(root, 'next', 'report.json'))
  assert.equal(
    await renameRetrying(join(root, 'next'), join(root, 'final')),
    true,
  )
  assert.ok(existsSync(join(root, 'final', 'report.json')))
})

test('an atomic write waits out a reader holding the file it replaces', async (t) => {
  const root = await folder(t)
  const file = join(root, 'progress.json')
  await writeFile(file, 'old')
  await holdBriefly(file)
  await writeAtomically(file, 'new')
  assert.equal(await readFile(file, 'utf8'), 'new')
})

test('a rename gives up at once on an error waiting cannot fix, and says when it had nothing left to do', async (t) => {
  const root = await folder(t)
  const started = performance.now()
  await assert.rejects(
    renameRetrying(join(root, 'missing'), join(root, 'final')),
    { code: 'ENOENT' },
  )
  assert.ok(performance.now() - started < 1000, 'no retries')
  await mkdir(join(root, 'next'))
  await writeFile(join(root, 'next', 'report.json'), '{}')
  await holdBriefly(join(root, 'next', 'report.json'))
  const settled = await renameRetrying(
    join(root, 'next'),
    join(root, 'final'),
    async () => true,
  )
  // Windows refuses the first try while the file is held; elsewhere the rename just works.
  assert.equal(settled, process.platform !== 'win32')
})
