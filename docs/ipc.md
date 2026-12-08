# IPC renderer recovery

For cache/navigation evidence that must survive without a reload, see the [fault-free observation workflow](observe.md). The recovery checks below reload the renderer and cannot establish session or account isolation.

This adapter tests renderer recovery after bounded **rejected IPC invocations** or **successful null results**. It supports initial-load discovery and opt-in [refresh experiments](refresh.md). It does not simulate HTTP status codes, Rust transport failures, token refresh, connection banners or native retry behavior. Use only read-only channels in a development build with known fixture data.

Unlike renderer HTTP routing, this boundary requires a small main-process hook. The local agent can perform the setup below; no interactive picker is required. Do not edit generated client files or access Electron's private handler map.

## Quick setup

`npx recovery-probe doctor` prints the hook code below with the path to load it from, and checks the setup once the app runs. Then `npx recovery-probe init` lists the channels the hook can fail, asks which one loads the screen and which others it needs, and runs [discovery](discovery.md). It saves the choice in `.recovery-probe/init/ipc/discover.json` and reuses it next time; `--fresh` asks again. The steps below are the manual setup and the explicit check.

## 1. Install in a separate tools folder

Node 22+ is required for the CLI. Electron 29's bundled Node can load the small CommonJS hook; it does not load Playwright into your main process.

```bash
mkdir recovery-probe-tools && cd recovery-probe-tools
npm install --save-dev recovery-probe playwright
node -p "require.resolve('recovery-probe/ipc')"
```

Note the absolute path the last command prints. No Chromium download is needed: the checker attaches to Electron.

## 2. Add a development-only registration hook

Before generated clients call `initIpc()` / register handlers, load the hook from the separate tools installation. The following is a CommonJS-style example; adapt to the project's existing module system and actual window getter:

```js
if (!app.isPackaged && process.env.RECOVERY_PROBE_IPC === '1') {
  const { installIpcProbe } = require(process.env.RECOVERY_PROBE_IPC_MODULE);
  globalThis.__recoveryProbeIpc = installIpcProbe(ipcMain, {
    enabled: true,
    channels: ['ExampleFiles::read', 'ExampleFiles::versions'],
    sender: () => mainWindow?.webContents,
  });
}
// Existing generated client initialization follows, unchanged.
```

Replace channel names with the exact existing read channels. Include the second channel if its result gates visible rows. `sender()` must return only the intended main window's WebContents; it may initially return undefined before that window exists. The dispatcher faults only that sender's main-frame calls. Background direct method calls, other windows and child frames do not consume the fault.

Set `RECOVERY_PROBE_IPC=1` and `RECOVERY_PROBE_IPC_MODULE` to the absolute `.cjs` path from step 1 when starting the development app. No company application's production dependency needs changing. Do not expose controls through preload or contextBridge.

For fault-free observation the hook also accepts optional `classify`, `pushChannels` and `classifyPush` options, which count calls per method label on shared channels and main-to-renderer pushes through `webContents.send` without storing arguments or payloads. Pushes through `mainFrame.send` or `postMessage` are not counted. See [Actions, tracked rows and delayed UI updates](observe.md#actions-tracked-rows-and-delayed-ui-updates).

Registration is captured using the public `ipcMain.handle` API. Install before registration, once per process. Unaffected calls keep their original arguments, receiver and return value/Promise. The adapter observes completion without recording arguments, results or full errors. Calling `dispose()` disarms and restores the registration function; existing dispatchers become transparent. Restart the development app to remove them entirely.

## 3. Enable both local debugging interfaces

Use the actual development startup command with these flags reaching **Electron**:

```text
--inspect=127.0.0.1:9229
--remote-debugging-address=127.0.0.1
--remote-debugging-port=9222
```

If startup already enables the Node inspector, inspect its actual port rather than adding a conflicting flag. The Node inspector controls the main-process probe; CDP observes the renderer. Both must remain loopback-only and be disabled after testing. Inspector access can execute main-process code; it is a development interface, not a production service.

Sign in with a fixture account, open the intended route, and keep the window visible and online. With Electron's default background throttling, a minimized window hides the page and stops the check. `"restoreWindow": true` in the scenario, or `--restore-window`, un-minimizes the window for the check and minimizes it again at the end; the report records both under `window`. An [observation](observe.md#a-minimized-or-covered-window) can instead keep a minimized or covered window drawing where it is with `"keepRendering": true`, which turns off its background throttling through the hook for the capture. Preserve hash navigation; when passing a `#/route` through Git Bash tooling, check that MSYS path conversion has not rewritten it. The checker uses the actual target WebContents URL, including hash/query, and reloads the existing page without requiring a route argument.

## Find the reads behind a screen

With the hook loaded and the screen open, `reads --inspector` reloads the window and lists the calls it made on every channel the hook captured, in the order of their first call, with how many failed. With a `classify` function in the hook, it also shows the method labels of shared channels, such as a single channel for a whole SDK. Writes are listed too, so pick the reads. It writes `discovery.json`, and a `scenario.json` for [discovery](discovery.md) with the channel filled in when there was only one.

```bash
npx recovery-probe reads --inspector http://127.0.0.1:9229 --cdp http://127.0.0.1:9222
```

```text
1. account:current (1 call(s))
2. orders:list (2 call(s))
3. bridge:invoke (6 call(s), 1 failed)
     Catalog.Search: 4
     Session.Refresh: 2
```

A channel the hook wasn't given can't appear, so give it every channel the app registers, not only the one you suspect. To see what a screen reads when you open it rather than when the window reloads, open another screen first and use [observation](observe.md). No faults are injected, and arguments and results are never recorded.

## 4. Generate one local scenario

The local agent should derive this configuration from the real handler names, retry policy and DOM. It should not guess the spinner selector or choose a row that virtualization hides. A fixture account with one known file is the simplest setup, not a library requirement. An existing authorized staging account can also be used if the agent verifies one uniquely selected, fully loaded file row remains visible after a fresh reload under the actual sort/filter. Do not use an all-rows selector on a large virtualized table or modify account data merely to make the assertion pass. If no reliable visible marker is available, stop and request suitable fixture data.

```json
{
  "cdp": "http://127.0.0.1:9222",
  "inspector": "http://127.0.0.1:9229",
  "channel": "ExampleFiles::read",
  "requiredChannels": ["ExampleFiles::versions"],
  "readySelector": "[data-testid='fixture-file-row']",
  "readyText": "rp-fixture-cube.fbx",
  "busySelector": "[data-testid='files-spinner']",
  "faults": ["rejection"],
  "baselineTimeoutMs": 15000,
  "retryDelayMs": 1000,
  "renderMarginMs": 1000
}
```

`readySelector` must identify exactly one visible element. `readyText` is required to reduce empty-state/stale-heading false positives. `busySelector` is optional; omit it unless verified. Default fault is `rejection`. Add `null-result` only when recovery after a resolved null is an explicit requirement. An IPC rejection is not evidence that HTTP 503, connection failure and malformed JSON were independently tested.

The recovery deadline is measured from the injected result and calculated as `retryDelayMs + 2 * baselineReadMs + renderMarginMs`. `baselineReadMs` is the measured target handler duration. The deadline must be 200–60000ms. These timing assumptions remain explicit; one baseline is not a statistically reliable latency bound.

## 5. Run without interactive prompts

From the tools folder:

```bash
npx recovery-probe check --config ./ipc-scenario.json
```

A fresh private report directory is created automatically. Repeat the same command for another run. `--out NEW_DIRECTORY` chooses an explicit output folder. Reports include baseline invocation counts, real-handler timings, injected count, successful real calls after injection, dependency results, and cleanup. Files are `report.html`, `report.json`, `scenario.json`, plus a local ignore rule.

The checker:

1. Requires the hook to have captured all watched channels and identifies its selected window. A temporary nonce verifies that the CDP renderer and main-process hook refer to the same window, even if another running app has the same URL; the nonce is then removed.
2. Reloads the current route to clear renderer query cache and verifies real data, exactly one target invocation, and successful dependency reads.
3. Arms one fault with a unique ID and bounded TTL, then reloads.
4. Requires exactly one injection, a later successful real target call, successful dependencies and the same visible content expectation. Extra target calls are inconclusive because unrelated refetches could resemble recovery.
5. Resets the plan in `finally`, checks that it is disarmed, and performs a fresh healthy reload as cleanup. Cleanup never promotes an earlier failure to a pass.

The global main-process control exposes `identify()`, `begin(...)`, `snapshot()`, `reset(id)`, `renew({ id, ttlMs })` and `dispose()` for local diagnostic use. Run IDs cannot be reused; a stale reset cannot disarm a newer run, and only the run that owns an observation can renew it, by at most 125 s at a time. Faults expire without CLI cleanup, and pending real calls block a new run rather than contaminate its observations.

## Result boundaries

- `RECOVERED`: the selected IPC recovery expectation passed.
- `RECOVERY_NOT_OBSERVED`: no verified recovery within the configured deadline; investigate against product expectations. `screenText` quotes what the screen showed instead, such as an empty state.
- `BASELINE_FAILED` / `BASELINE_AMBIGUOUS`: healthy setup or exactly-one-invocation assumption not established; no recovery verdict. A `BASELINE_FAILED` baseline has a `reason`: the first of the call, a required channel or the ready element that was missing.
- `DEPENDENCY_FAILED` / `DEPENDENCY_NOT_READY`: a separate prerequisite failed or did not finish; not attributed to the selected recovery path.
- `FAULT_NOT_TRIGGERED`: the configured invocation did not consume exactly one fault.
- `TRAFFIC_AMBIGUOUS`: extra target traffic prevents identifying the expected single retry.
- `TARGET_NAVIGATED`: the selected renderer left the intended screen.
- `ENVIRONMENT_BLOCKED`: a sampled check found the renderer hidden or offline; retry may be paused.

Exit codes: 0 all checks plus cleanup passed; 1 an observed recovery failure; 2 setup/inconclusive. Sampling cannot prove that no very brief visibility transition occurred. A successful handler return also does not certify its response schema; the fixture content assertion remains necessary. In the default explicit verifier, two consecutive failures are not injected; exhausting a one-retry policy is a separate product expectation.

## Inspector reliability and uncertain replies

The inspector evaluates synchronous controls without `awaitPromise`. Window identification uses a retained remote Promise followed by `Runtime.awaitPromise`, then releases its object group. This avoids the observed Electron main-process `Promise was collected` failure for implicit awaiting of plain values.

A failed `begin` reply does not prove that arming failed. The checker records the ID before sending, attempts reset by that ID even on protocol errors, and independently reads back `armed: null`. It never retries begin or uses an unscoped reset to clear another run. If the inspector is unavailable or a plan remains armed, cleanup is unverified: stop the test app rather than continue. The hook's TTL remains a fallback, not a claim that cleanup succeeded. A protocol failure produces no application recovery verdict.

All reports remain local. No AI service or source upload is used. The app still contacts its configured backend on real calls. After testing, disable the development flags and revert only the hook changes introduced for this test, preserving pre-existing work.

## Discovery

`discover` fails the selected channel in a few fixed ways, and finally on every attempt, and compares the screen with healthy runs, without a ready selector. See [Discovery](discovery.md).

## Action check

`action` checks what the user sees after an action that writes, such as Send or Save. Add the write channel to the hook's `channels`, open the screen, then run:

```json
{
  "channel": "contacts:invite",
  "setup": [
    { "waitFor": "[data-testid='add-contact']" },
    { "click": "[data-testid='add-contact']" },
    { "waitFor": "input[name='email']" },
    { "fill": "input[name='email']", "value": "someone@example.invalid" }
  ],
  "action": { "role": "button", "name": "Add" }
}
```

```sh
npx recovery-probe action --config ./action.json
```

Each run reloads the screen, runs `setup` (start with a `waitFor`, because it begins right after the reload), clicks `action` and samples the screen for `observationMs` (default 6000). The hook answers every request on `channel` after `latencyMs` (default 400), so nothing is written:

| Run | The hook answers with | Reported |
|---|---|---|
| success | an empty result, like a 204 | the reference for what success looks like |
| failure | a rejection | `SILENT_FAILURE`, `FALSE_SUCCESS`, `UNCLEAR_FEEDBACK` or `FEEDBACK_SHOWN` |
| double-click | a rejection | `DUPLICATE_SUBMIT` or `SINGLE_SUBMIT` |

- **Silent failure:** the failed request leaves the screen as it was, without an error.
- **False success:** after the failure, the user sees what a success shows.
- **Feedback:** a recognised error appears, or a status or alert message (such as a toast) that differs from the one a success shows. Messages are compared by hash only.
- **Uncaught error:** any run raises an uncaught error or rejection (`UNCAUGHT_ERROR`). A development error overlay, such as webpack's, counts as one and is removed so it doesn't hide the app.
- **No request:** if the action never calls `channel`, the result is `NO_REQUEST`; check the channel, the setup steps and the app's input validation.

The hook answers up to 10 requests per run; more than that reach the app's own handler and are reported as `REAL_REQUEST_SENT`. The plan is armed right before the click, so slow setup can't outlive it. `fill` values stay in your scenario file and are never written to the report.

Simulated success is an empty result. An action whose success handling needs data from the response may treat it as a failure; review the success run before trusting the comparison. The check needs a hook from 0.5.0 or later, which supports `delayMs` in fault plans.
