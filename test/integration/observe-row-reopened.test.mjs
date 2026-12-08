import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { readFile } from 'node:fs/promises'
import { chromium } from 'playwright'
import { observationConfig } from '../../dist/workflows/observe/config.mjs'
import { runObservation } from '../../dist/workflows/observe/capture.mjs'
import { httpObservationAdapter } from '../../dist/workflows/observe/adapters.mjs'
import { observationSteps } from '../../dist/workflows/observe/steps.mjs'
import { runSteps } from '../../dist/workflows/observe/step-runner.mjs'
import { observationSummary } from '../../dist/workflows/observe/summaries.mjs'
import { runEvidence } from '../../dist/tools/compare/reports.mjs'
import { compareRuns } from '../../dist/tools/compare/run.mjs'
import { listen } from '../helpers/ports.mjs'

/** @typedef {import('../../dist/workflows/observe/reopened.mjs').RowReopenedFinding} RowReopenedFinding */

// compare reads reports back from their JSON files.
const saved = (report) => JSON.parse(JSON.stringify(report))

// What the item shows, by milliseconds since the retry.
const timeline = (fixed, sinceRetry) => {
  if (sinceRetry === null) return 'Failed'
  if (fixed) return sinceRetry < 800 ? 'Downloading' : 'Installed'
  if (sinceRetry < 600) return 'Installed'
  return sinceRetry < 1400 ? 'Downloading' : 'Installed'
}

let browser, server, origin, retriedAt
before(async () => {
  const html = await readFile(
    new URL('../fixtures/retry.html', import.meta.url),
  )
  server = createServer((request, response) => {
    const url = new URL(request.url, 'http://fixture')
    const json = (value) => {
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end(JSON.stringify(value))
    }
    if (url.pathname === '/api/library/retry') {
      retriedAt = Date.now()
      json({ ok: true })
    } else if (url.pathname === '/api/library') {
      const fixed = url.searchParams.get('fixed') === 'true'
      json({
        state: timeline(fixed, retriedAt && Date.now() - retriedAt),
      })
    } else {
      response.writeHead(200, { 'content-type': 'text/html' })
      response.end(html)
    }
  })
  origin = `http://127.0.0.1:${await listen(server)}`
  browser = await chromium.launch({ headless: true })
})
after(async () => {
  await browser?.close()
  if (server)
    await new Promise((resolve) => {
      server.close(resolve)
      server.closeAllConnections()
    })
})

const config = () =>
  observationConfig({
    transport: 'http',
    endpoint: origin + '/api/library',
    regionSelector: '#library',
    contentSelector: 'li[data-item]',
    rows: {
      selector: 'li[data-item]',
      key: '.name',
      state: '.state',
      states: ['Failed', 'Downloading', 'Installed'],
      done: ['Installed'],
      aliases: { item: 'synthetic-private-item' },
    },
    actions: [{ name: 'retry', selector: '[data-retry]' }],
    sampleMs: 50,
    observationMs: 3000,
  })
const steps = observationSteps([
  { wait: 300 },
  { click: '[data-retry]' },
  { wait: 2200 },
])

async function capture(fixed) {
  retriedAt = null
  const c = config()
  const page = await browser.newPage()
  try {
    await page.goto(origin + (fixed ? '/?fixed=true' : '/'))
    await page.waitForSelector('li[data-item]')
    return await runObservation(page, c, httpObservationAdapter(page, c), {
      operator: ({ mark, signal, elapsed }) =>
        runSteps(page, steps, { mark, signal, elapsed }),
    })
  } finally {
    await page.close()
  }
}

const reopened = (report) =>
  /** @type {RowReopenedFinding[]} */ (
    report.findings.filter((f) => f.code === 'ROW_REOPENED')
  )

test(
  'an item shown installed after a retry and then downloading again is reported as ROW_REOPENED',
  { timeout: 60000 },
  async () => {
    const broken = await capture(false)
    assert.equal(broken.captureComplete, true, JSON.stringify(broken.coverage))
    const findings = reopened(broken)
    assert.equal(findings.length, 1, JSON.stringify(broken.findings))
    const [finding] = findings
    assert.equal(finding.row, 'item')
    assert.equal(finding.doneState, 'Installed')
    assert.equal(finding.state, 'Downloading')
    assert.ok(finding.samples > 1)
    assert.ok(finding.doneAgainByMs > finding.lastSeenMs)
    assert.equal(finding.afterAction.name, 'retry')
    assert.equal(finding.summary, observationSummary(finding))
    assert.ok(
      !JSON.stringify(broken).includes('synthetic-private'),
      'the row key is never stored',
    )

    const fixed = await capture(true)
    assert.equal(fixed.captureComplete, true, JSON.stringify(fixed.coverage))
    assert.deepEqual(reopened(fixed), [])
    const comparison = compareRuns(
      [runEvidence(saved(broken), 'broken')],
      [runEvidence(saved(fixed), 'fixed')],
    )
    assert.equal(
      comparison.changes.find((c) => c.code === 'ROW_REOPENED').status,
      'GONE',
      comparison.summary,
    )
  },
)
