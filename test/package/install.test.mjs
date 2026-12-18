import { createInterface } from 'node:readline'
import { once } from 'node:events'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import { promisify } from 'node:util'
import {
  mkdtemp,
  mkdir,
  writeFile,
  rm,
  access,
  readFile,
  readdir,
  symlink,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, relative, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

const exec = promisify(execFile)
const root = fileURLToPath(new URL('../../', import.meta.url))
/** Every file under `directory`, subfolders included, as a path relative to it with `/`. */
const filesUnder = async (/** @type {string} */ directory) =>
  (await readdir(directory, { recursive: true, withFileTypes: true }))
    .filter((entry) => entry.isFile())
    .map((entry) =>
      relative(directory, join(entry.parentPath, entry.name))
        .split(sep)
        .join('/'),
    )
// Invoke the JS entry point with Node; .bin launchers differ on Windows.
const tsc = join(root, 'node_modules', 'typescript', 'bin', 'tsc')
const directoryLinkType = process.platform === 'win32' ? 'junction' : 'dir'
const { version } = JSON.parse(
  await readFile(join(root, 'package.json'), 'utf8'),
)

test(
  'a clean consumer installs the packed package and verifies exports, types and CLI',
  { timeout: 300000 },
  async () => {
    const temp = await mkdtemp(join(tmpdir(), 'recovery-probe-consumer-'))
    const consumer = join(temp, 'consumer')
    const npmCli = process.env.npm_execpath
    assert.ok(npmCli, 'Run this integration check with npm run test:package')
    // Installing the tarball has taken over 25 s on a busy Windows runner.
    const npmTimeoutMs = 120000
    const npm = async (args, cwd) =>
      exec(
        process.execPath,
        [
          npmCli,
          ...args,
          '--offline',
          '--ignore-scripts',
          '--no-audit',
          '--no-fund',
          '--cache',
          join(temp, 'cache'),
        ],
        {
          cwd,
          timeout: npmTimeoutMs,
          // A parent `npm publish --dry-run` exports this setting. The nested pack
          // must still create a tarball so the consumer-install check remains real.
          env: { ...process.env, npm_config_dry_run: 'false' },
        },
      ).catch((error) => {
        // npm stopped at the timeout prints nothing, so say why it failed.
        if (error.killed) error.message += `\nStopped after ${npmTimeoutMs} ms.`
        throw error
      })
    try {
      await mkdir(consumer)
      await writeFile(
        join(consumer, 'package.json'),
        '{"private":true,"type":"module"}\n',
      )
      const packed = JSON.parse(
        (await npm(['pack', '--json', '--pack-destination', temp], root))
          .stdout,
      )[0]
      assert.equal(packed.name, 'recovery-probe')
      assert.equal(packed.version, version)
      for (const path of [
        'dist/workflows/observe/report.mjs',
        'dist/reports/templates/observation.html',
        'dist/ipc-probe.cjs',
        'docs/ci.md',
        'examples/ci/run.mjs',
        'examples/ci/verify.mjs',
        'examples/ci/scenario.json',
        'examples/job-recovery.mjs',
        'examples/job-recovery/check.mjs',
      ])
        assert.ok(
          packed.files.some((file) => file.path === path),
          path,
        )
      assert.ok(
        packed.files.some((file) => file.path === 'dist/fetch-fault.d.mts'),
        'the declaration generated from the TypeScript source',
      )
      for (const path of [
        'dist/net-fault.d.mts',
        'docs/net.md',
        'dist/targets/android.mjs',
        'docs/android.md',
      ])
        assert.ok(
          packed.files.some((file) => file.path === path),
          path,
        )
      assert.ok(packed.files.some((file) => file.path === 'CHANGELOG.md'))
      for (const doc of await filesUnder(join(root, 'docs')))
        assert.ok(
          packed.files.some((file) => file.path === `docs/${doc}`),
          `docs/${doc}`,
        )
      assert.ok(
        packed.files.every(
          (file) =>
            !file.path.startsWith('test/') &&
            !file.path.startsWith('artifacts/') &&
            !file.path.startsWith('src/'),
        ),
      )
      await npm(['install', join(temp, packed.filename)], consumer)
      await assert.rejects(
        access(join(consumer, 'node_modules', 'playwright')),
        (/** @type {NodeJS.ErrnoException} */ error) => error.code === 'ENOENT',
      )

      const cli = join(
        consumer,
        'node_modules',
        'recovery-probe',
        'bin',
        'recovery-probe.mjs',
      )
      // Before linking any optional peer into the clean, offline consumer.
      await checkMcp(cli, consumer, false)
      const installedPackage = JSON.parse(
        await readFile(
          join(consumer, 'node_modules', 'recovery-probe', 'package.json'),
          'utf8',
        ),
      )
      assert.equal(installedPackage.private, undefined)
      assert.deepEqual(installedPackage.engines, { node: '>=22' })
      assert.equal(
        installedPackage.publishConfig.tag,
        version.includes('-') ? 'next' : 'latest',
      )

      await writeFile(
        join(consumer, 'check.mjs'),
        `
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { defaultFaults, ProbeError, withFault } from 'recovery-probe';
import { createFaultFetch } from 'recovery-probe/fetch';
assert.equal(defaultFaults.length, 3);
assert.equal(ProbeError.name, 'ProbeError');
assert.equal(typeof withFault, 'function');
const { installIpcProbe } = await import('recovery-probe/ipc');
assert.equal(typeof installIpcProbe, 'function');
const inspector = await import('recovery-probe/ipc-inspector');
assert.equal(typeof inspector.connectIpcInspector, 'function');
assert.equal(typeof inspector.callIpcInspector, 'function');
const { createRequire } = await import('node:module');
assert.equal(typeof createRequire(import.meta.url)('recovery-probe/ipc').installIpcProbe, 'function');
const desktop = await import('recovery-probe/desktop');
assert.equal(typeof desktop.checkDesktop, 'function');
const { startNetworkFaultProxy } = await import('recovery-probe/net');
const network = await startNetworkFaultProxy({ rules: [{ host: 'example.test', fault: 'refuse' }] });
assert.equal(network.env().HTTPS_PROXY, network.url);
await network.close();
const server = createServer((request, response) => {
  response.setHeader('Content-Type', 'application/json');
  response.end(JSON.stringify({ result: 'consumer received real data' }));
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
try {
  const url = 'http://127.0.0.1:' + server.address().port + '/data';
  const probe = createFaultFetch(fetch, { url, kind: 'http-error' });
  assert.equal((await probe.fetch(url)).status, 503);
  assert.deepEqual(await (await probe.fetch(url)).json(), { result: 'consumer received real data' });
  probe.assertApplied();
  console.log('INSTALLED_CONSUMER_OK');
} finally {
  await new Promise((resolve, reject) => {
    server.close(error => error ? reject(error) : resolve());
    server.closeAllConnections();
  });
}
`,
      )
      const result = await exec(process.execPath, ['check.mjs'], {
        cwd: consumer,
        timeout: 10000,
      })
      assert.match(result.stdout, /INSTALLED_CONSUMER_OK/)

      await writeFile(
        join(consumer, 'check.mts'),
        `
import { createFaultFetch, type FetchFaultStats } from 'recovery-probe/fetch';
import { installIpcProbe, type IpcProbe } from 'recovery-probe/ipc';
import { connectIpcInspector } from 'recovery-probe/ipc-inspector';
import { startNetworkFaultProxy, connectNetworkFaults, type NetworkFaultControl, type NetworkFaultProxy, type NetworkFaultRule } from 'recovery-probe/net';
const networkControl: NetworkFaultControl = connectNetworkFaults('http://127.0.0.1:8899');
void networkControl;
const inspector = await connectIpcInspector();
const snapshot = await inspector.call('snapshot');
const timestamp: number | null | undefined = snapshot?.channels['fixture:read'].lastCompletedAt;
const identity = await inspector.call('identify');
const capability: boolean = identity.capabilities.observation;
// @ts-expect-error Unsupported controls cannot be called through the typed inspector API.
void inspector.call('execute-arbitrary-script');
void timestamp; void capability;
const ipc: IpcProbe = installIpcProbe({handle() {}}, {enabled: true, channels: ['fixture:read'], sender: () => undefined});
// @ts-expect-error IPC faults must not be mislabeled as HTTP failures.
ipc.begin({id: 'test', channel: 'fixture:read', fault: 'http-error'});
// @ts-expect-error Observations cannot inject faults.
ipc.begin({id: 'test', channel: 'fixture:read', observation: true, fault: 'rejection'});
const probe = createFaultFetch(fetch, { url: 'https://example.test/data', kind: 'http-error' });
const response: Promise<Response> = probe.fetch('https://example.test/data');
const stats: FetchFaultStats = probe.assertApplied();
// @ts-expect-error Unsupported faults must be rejected by the public types.
createFaultFetch(fetch, { url: 'https://example.test/data', kind: 'not-a-fault' });
const rule: NetworkFaultRule = { host: 'example.test', fault: 'stall', untilMs: 1000 };
const network: Promise<NetworkFaultProxy> = startNetworkFaultProxy({ rules: [rule] });
// @ts-expect-error Network faults fail whole connections; they have no HTTP status.
startNetworkFaultProxy({ rules: [{ host: 'example.test', fault: 'http-error' }] });
void response; void stats; void network;
`,
      )
      await exec(
        process.execPath,
        [
          tsc,
          '--noEmit',
          '--strict',
          '--module',
          'NodeNext',
          '--target',
          'ES2022',
          '--lib',
          'ES2022,DOM,DOM.Iterable',
          'check.mts',
        ],
        { cwd: consumer, timeout: 15000 },
      )

      await symlink(
        join(root, 'node_modules', 'playwright'),
        join(consumer, 'node_modules', 'playwright'),
        directoryLinkType,
      )
      await symlink(
        join(root, 'node_modules', 'playwright-core'),
        join(consumer, 'node_modules', 'playwright-core'),
        directoryLinkType,
      )
      await mkdir(join(consumer, 'node_modules', '@types'))
      await symlink(
        join(root, 'node_modules', '@types', 'node'),
        join(consumer, 'node_modules', '@types', 'node'),
        directoryLinkType,
      )
      await writeFile(
        join(consumer, 'check-main.mts'),
        `
import type { Page } from 'playwright';
import { checkWeb, type WebConfig } from 'recovery-probe/web';
import { withFault, type FaultStats } from 'recovery-probe';
declare const page: Page;
const result: Promise<FaultStats> = withFault(page, {
  match: '**/api/profile',
  kind: 'http-error',
  status: 503,
}, async () => {});
// @ts-expect-error Invalid public fault kinds must fail type-checking.
void withFault(page, { match: '**/*', kind: 'not-a-fault' }, async () => {});
void result;
const webConfig: WebConfig = { pageUrl: 'http://localhost:3000', endpoint: 'http://localhost:3000/api/data', readySelector: '#data', recovery: 'automatic' };
void checkWeb(webConfig);
`,
      )
      await exec(
        process.execPath,
        [
          tsc,
          '--noEmit',
          '--strict',
          '--module',
          'NodeNext',
          '--target',
          'ES2022',
          '--lib',
          'ES2022,DOM,DOM.Iterable,ESNext.Disposable',
          '--types',
          'node',
          'check-main.mts',
        ],
        { cwd: consumer, timeout: 15000 },
      )

      const help = await exec(process.execPath, [cli, '--help'], {
        cwd: consumer,
        timeout: 10000,
      })
      assert.ok(help.stdout.includes('Recovery Probe ' + version))
      assert.match(help.stdout, /--config/)
      const startHelp = await exec(process.execPath, [cli, 'start', '--help'], {
        cwd: consumer,
        timeout: 10000,
      })
      assert.match(startHelp.stdout, /start web/)
      assert.match(startHelp.stdout, /--fresh/)
      const checkHelp = await exec(process.execPath, [cli, 'check', '--help'], {
        cwd: consumer,
        timeout: 10000,
      })
      assert.match(checkHelp.stdout, /Node inspector/)
      const observeHelp = await exec(
        process.execPath,
        [cli, 'observe', '--help'],
        { cwd: consumer, timeout: 10000 },
      )
      assert.match(observeHelp.stdout, /No reload/)
      assert.ok(packed.files.some((file) => file.path === 'docs/observe.md'))
      await checkMcp(cli, consumer, true)
      assert.ok(packed.files.some((file) => file.path === 'docs/mcp.md'))
      // The scanner is in the package; TypeScript stays the project's choice.
      const suspectsHelp = await exec(
        process.execPath,
        [cli, 'suspects', '--help'],
        { cwd: consumer, timeout: 10000 },
      )
      assert.match(suspectsHelp.stdout, /UNKNOWN_AS_EMPTY/)
      assert.ok(packed.files.some((file) => file.path === 'docs/suspects.md'))
      const compareHelp = await exec(
        process.execPath,
        [cli, 'compare', '--help'],
        { cwd: consumer, timeout: 10000 },
      )
      assert.match(compareHelp.stdout, /--before REPORT/)
      assert.ok(packed.files.some((file) => file.path === 'docs/compare.md'))
      const watchHelp = await exec(process.execPath, [cli, 'watch', '--help'], {
        cwd: consumer,
        timeout: 10000,
      })
      assert.match(watchHelp.stdout, /reruns the check/)
      assert.ok(packed.files.some((file) => file.path === 'docs/watch.md'))
      await writeFile(
        join(consumer, 'store.ts'),
        'export const rows = async () => (await load()) ?? []',
      )
      await assert.rejects(
        exec(process.execPath, [cli, 'suspects'], {
          cwd: consumer,
          timeout: 10000,
        }),
        (/** @type {{ stderr: string }} */ error) =>
          /npm install --save-dev typescript/.test(error.stderr),
      )
      const readsHelp = await exec(process.execPath, [cli, 'reads', '--help'], {
        cwd: consumer,
        timeout: 10000,
      })
      assert.match(readsHelp.stdout, /lists the GET fetch\/XHR JSON reads/)
      const loginHelp = await exec(process.execPath, [cli, 'login', '--help'], {
        cwd: consumer,
        timeout: 10000,
      })
      assert.match(loginHelp.stdout, /Sign in, then press Enter/)
      const repairHelp = await exec(
        process.execPath,
        [cli, 'repair', '--help'],
        { cwd: consumer, timeout: 10000 },
      )
      assert.match(repairHelp.stdout, /--allow-source-upload/)
      // Imports recovery-probe/fetch the way a copy in a consumer's tests would.
      const jobRecovery = await exec(
        process.execPath,
        [
          join(
            consumer,
            'node_modules',
            'recovery-probe',
            'examples',
            'job-recovery.mjs',
          ),
        ],
        { cwd: consumer, timeout: 10000 },
      )
      assert.match(jobRecovery.stdout, /^Demonstration verified/m)
      const versionResult = await exec(process.execPath, [cli, '--version'], {
        cwd: consumer,
        timeout: 10000,
      })
      assert.equal(versionResult.stdout.trim(), version)
      // npm exec exercises the installed bin mapping, including Windows .cmd shims.
      const binVersion = await exec(
        process.execPath,
        [
          npmCli,
          'exec',
          '--offline',
          '--yes=false',
          '--cache',
          join(temp, 'cache'),
          '--',
          'recovery-probe',
          '--version',
        ],
        { cwd: consumer, timeout: 10000 },
      )
      assert.equal(binVersion.stdout.trim(), version)
    } finally {
      await rm(temp, { recursive: true, force: true })
    }
  },
)

async function checkMcp(cli, cwd, hasPlaywright) {
  const server = spawn(process.execPath, [cli, 'mcp'], {
    cwd,
    stdio: ['pipe', 'pipe', 'inherit'],
    timeout: 20000,
  })
  const closed = once(server, 'close')
  const lines = createInterface({ input: server.stdout })[
    Symbol.asyncIterator
  ]()
  let id = 0
  const send = (message) =>
    server.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n')
  async function request(method, params = {}) {
    send({ id: ++id, method, params })
    const line = await lines.next()
    assert.ok(!line.done, 'MCP exited before replying to ' + method)
    const reply = JSON.parse(line.value)
    assert.equal(reply.id, id)
    assert.equal(reply.error, undefined)
    return reply.result
  }
  try {
    const info = await request('initialize', {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'consumer', version: '0' },
    })
    assert.deepEqual(info.serverInfo, { name: 'recovery-probe', version })
    send({ method: 'notifications/initialized' })
    const { tools } = await request('tools/list')
    assert.equal(new Set(tools.map((tool) => tool.name)).size, 12)
    if (!hasPlaywright) {
      const result = await request('tools/call', {
        name: 'find_page_reads',
        arguments: { url: 'http://127.0.0.1:1/' },
      })
      assert.equal(result.isError, true)
      assert.match(result.content[0].text, /npm install .*playwright/)
      assert.match(result.content[0].text, /playwright install chromium/)
      assert.deepEqual(await request('ping'), {})
    }
  } finally {
    server.stdin.end()
  }
  assert.equal((await closed)[0], 0)
}
