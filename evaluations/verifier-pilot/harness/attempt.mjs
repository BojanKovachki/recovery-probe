// One agent session: its folder is prepared, the agent runs under the session's time limit,
// and its record, full transcript and final diff land in the grading folder, whatever happens.
import { realpathSync } from 'node:fs'
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { performance } from 'node:perf_hooks'
import { runCommand } from '../../../dist/tools/process.mjs'
import { caseEnvironment } from './grading.mjs'
import { git, prepareSession } from './workspace.mjs'

// The long form of the temporary folder: Windows can name it in its 8.3 short form, which
// Claude Code refuses file tools in, and where tools that compare paths, such as Vite, fail.
const TEMP = realpathSync.native(tmpdir())

/** The session's folder: a fresh one under the system's temporary folder. */
export const sessionFolder = (run, id) =>
  join(TEMP, 'rp-verifier-pilot', run, id)

/** Where a session's record lives: the grading folder, which agents are denied. */
export const recordFolder = (grading, run, id) => join(grading, 'runs', run, id)

/**
 * A session's cost and where it comes from: the total the agent's output reports in `field`;
 * else, for a session stopped before it reported one, an estimate from the token use its
 * messages record, at `prices` in US$ per million tokens; else 'missing', never a guessed zero.
 * @returns {Promise<{ costUsd: number | 'missing', costFrom?: 'reported' | 'token use' }>}
 */
export async function costOf(transcript, field, prices) {
  const text = await readFile(transcript, 'utf8').catch(() => '')
  const events = text.split('\n').flatMap((line) => {
    try {
      return [JSON.parse(line)]
    } catch {
      return []
    }
  })
  const reported = events.findLast(
    (event) => typeof event?.[field] === 'number',
  )
  if (reported) return { costUsd: reported[field], costFrom: 'reported' }
  // Each message's usage as it started, which the stream repeats with each of its content blocks,
  // and its final output count, which only its message_delta stream event carries.
  const usage = new Map()
  const output = new Map()
  // The message each agent is streaming, by the tool use that started the agent (null: the main one).
  const streaming = new Map()
  for (const event of events.filter(Boolean)) {
    if (event.type === 'assistant' && event.message?.id && event.message.usage)
      usage.set(event.message.id, event.message.usage)
    if (event.type !== 'stream_event') continue
    const { event: part, parent_tool_use_id: agent = null } = event
    if (part?.type === 'message_start' && part.message?.id) {
      streaming.set(agent, part.message.id)
      if (!usage.has(part.message.id) && part.message.usage)
        usage.set(part.message.id, part.message.usage)
    } else if (
      part?.type === 'message_delta' &&
      typeof part.usage?.output_tokens === 'number'
    )
      output.set(streaming.get(agent), part.usage.output_tokens)
  }
  if (!prices || !usage.size) return { costUsd: 'missing' }
  let perMillion = 0
  for (const [id, used] of usage) {
    const written = used.cache_creation_input_tokens ?? 0
    const writtenForAnHour = used.cache_creation?.ephemeral_1h_input_tokens ?? 0
    perMillion +=
      (used.input_tokens ?? 0) * prices.input +
      (output.get(id) ?? used.output_tokens ?? 0) * prices.output +
      (used.cache_read_input_tokens ?? 0) * prices.cacheRead +
      (written - writtenForAnHour) * prices.cacheWrite5m +
      writtenForAnHour * prices.cacheWrite1h
  }
  return { costUsd: perMillion / 1e6, costFrom: 'token use' }
}

/** `template` with each {name} replaced by its value. */
const filled = (template, values) =>
  template.map((arg) =>
    arg.replace(/\{(\w+)\}/g, (_, key) => values[key] ?? `{${key}}`),
  )

/** Everything the agent changed from the pilot base, untracked files included. */
async function finalDiff(workspace) {
  await git(workspace, 'add', '-A')
  const { stdout } = await git(workspace, 'diff', '--cached', 'main')
  return stdout
}

/**
 * Runs one session and returns its record. The record is written before setup starts and
 * again at the end, so a failed setup or a timeout is never lost.
 */
export async function runSession({
  session,
  testCase,
  pilot,
  grading,
  run,
  agent,
}) {
  const records = recordFolder(grading, run, session.id)
  await mkdir(records, { recursive: true })
  const record = {
    session,
    startedAt: new Date().toISOString(),
    status: 'setting-up',
  }
  const save = () =>
    writeFile(
      join(records, 'attempt.json'),
      `${JSON.stringify(record, null, 2)}\n`,
    )
  await save()
  const folder = sessionFolder(run, session.id)
  await rm(folder, { recursive: true, force: true })
  try {
    let prepared
    try {
      prepared = await prepareSession({
        testCase,
        arm: session.arm,
        folder,
        grading,
        cli: agent.recoveryProbe,
        setupCache: agent.setupCache,
      })
    } catch (error) {
      Object.assign(record, {
        status: 'setup-failed',
        error: error.message,
        endedAt: new Date().toISOString(),
      })
      await save()
      return record
    }
    const command = filled(pilot.agent.command, {
      ...agent.values,
      ...prepared,
    })
    const transcript = join(records, 'transcript.log')
    const started = performance.now()
    const result = await runCommand(
      command,
      prepared.workspace,
      agent.sessionMs,
      { log: transcript, env: caseEnvironment(testCase) },
    )
    await writeFile(
      join(records, 'diff.patch'),
      await finalDiff(prepared.workspace),
    )
    Object.assign(record, {
      status: result.timedOut
        ? 'timed-out'
        : result.error
          ? 'failed-to-start'
          : result.code === 0
            ? 'completed'
            : 'failed',
      exitCode: result.code,
      durationMs: Math.round(performance.now() - started),
      ...(await costOf(
        transcript,
        pilot.agent.costField,
        pilot.agent.prices?.[agent.values.model],
      )),
      denied: prepared.denied,
      endedAt: new Date().toISOString(),
    })
    await save()
    return record
  } finally {
    await rm(folder, { recursive: true, force: true, maxRetries: 5 })
  }
}
