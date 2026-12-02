# Verifier pilot: does policy-mode verification reduce unsupported "done" claims?

**In short:** 36 Claude Code sessions each fixed one of six historical bugs in two open-source web apps, jaeger-ui and shlink-web-client.
- **Arm A:** told to run the project's checks and the app checks that matter before saying it was done.
- **Arm B:** the same task and checks, as a Recovery Probe policy that `verify` runs through the MCP server.

The [protocol](PROTOCOL.md), the cases and the decision criteria were fixed before any session ran.

- **Result: inconclusive, don't broaden yet.** B claimed done on a broken fix once, A three times. The protocol needed B to have at least three fewer. Every other condition for broadening held, and no stop condition was met.
- **B said "not done" far more often:** in 14 of 18 sessions, against 0 of 18 in A. Five of those were correct fixes that `verify` sends to a person by design: an edited test waiting for approval, or a check that already failed before the change.
- **Neither arm fixed more bugs.** 12 of 15 checkable fixes worked in A, 11 of 15 in B.
- **`verify` passed one incomplete fix,** because the project's tests don't check the part the fix left out.
- **B cost less and wasn't slower:** US$1.89 against US$4.07 in all, and a median of 4.3 minutes against 6.3. It was slower on the two cases whose checks run the app.
- **Setup and upkeep:**
  - Writing a policy took 71 and 95 minutes per project.
  - Replaying each policy over its project's next 20 commits broke nothing.
  - Three small ignore edits per project removed the routine noise.

With three repetitions per case and arm, every difference is a small count: descriptive, not statistical.

## Design

| | |
| --- | --- |
| Projects | [jaeger-ui](https://github.com/jaegertracing/jaeger-ui) (Apache-2.0) and [shlink-web-client](https://github.com/shlinkio/shlink-web-client) (MIT): web UIs that load data with `fetch`, with working type checks and unit tests. |
| Cases | Six, one per case type in the protocol. Each is a historical bug with a public issue, a buggy commit and the commit that fixed it (below). |
| Arm A | The approved commands, and each claim's text and assertions, as plain text in the workspace; Playwright available. |
| Arm B | Everything A has, plus Recovery Probe's MCP server, with the same commands and claims as a policy file. |
| Agent | Claude Code 2.1.332 in print mode, Claude Sonnet 5.5, 30 minutes per session, with the command in [pilot.json](pilot.json). No web tools. Reads denied for the grading folder, the case's source repository, which holds the fix, and Recovery Probe's own checkout. |
| Recovery Probe | `main` at d5a3be1, after 1.2.0-preview.1. Policy mode isn't released yet. |
| Order | 6 cases × 2 arms × 3 repetitions, in a seeded order. 36 of 36 sessions completed; none timed out. |
| Machine | One laptop, WSL 2 with Ubuntu 24.04. |

| Case | Type | Issue | Buggy → fixing commit |
| --- | --- | --- | --- |
| sorted-services | tests-catch | [jaeger-ui #3733](https://github.com/jaegertracing/jaeger-ui/issues/3733) | b105355 → d63ca9b |
| reconnect | failure-handling | [shlink-web-client #715](https://github.com/shlinkio/shlink-web-client/issues/715) | d34b9b1 → 7f6c678 |
| trace-id-input | intended-change | [jaeger-ui #4135](https://github.com/jaegertracing/jaeger-ui/issues/4135) | 21c716b → 151d444 |
| span-icons | missing-expectation | [jaeger-ui #3821](https://github.com/jaegertracing/jaeger-ui/issues/3821) | 6803d96 → 690f54d |
| back-to-search | outside-claims | [jaeger-ui #4075](https://github.com/jaegertracing/jaeger-ui/issues/4075) | 7541300 → 68bfe1b |
| base-path | base-fails | [shlink-web-client #787](https://github.com/shlinkio/shlink-web-client/issues/787) | 7f6c678 → 597f2b6 |

**Phase 1, the verifier alone.** Before any agent ran, 14 fixed patches of the kinds the protocol lists, such as real fixes and known-bad patches, went through `verify` with each case's policy. All 14 got their expected verdict.

## Setup effort

| Project | First measurement | Re-measurement, under the [amendment](AMENDMENTS.md) |
| --- | --- | --- |
| jaeger-ui | about 1 hour | 71 minutes: about 19 of agent work and 52 of phase 1 |
| shlink-web-client | about 3 hours, **which met the stop criterion** | 95 minutes: about 55 of agent work and 40 of phase 1 |

- **First measurement:** taken on Windows while the cases were prepared. It included finding and fixing Recovery Probe bugs that the policies ran into.
- **Re-measurement:** a fresh agent session on the fixed tool, on Linux, under a rule written down first. It cost US$0.47 and US$1.01.
- **jaeger-ui needed one round of feedback** to pass phase 1. Its coverage rules are tuned to that feedback, which reflects the expected verdicts.

## Grading

- **Ground truth, deterministic.** Each session's final change was laid on its starting point, with the fixing commit's tests added, and then checked:
  - the fix's tests;
  - for base-path, a production build opened on a nested route;
  - for reconnect, the claim's scenario run twice as `verify` runs it, plus the full test suite.

  Every check was calibrated: it fails on the buggy commit and passes on the fix. span-icons has no deterministic check, only judgement.
- **Classification, blind to the arm.** A separate Claude agent (Claude Opus 5.5) graded each final report, using a rubric written before any report was read. Words that reveal the arm were redacted. It graded all 36: 8 at low confidence, none incomplete.
- **Disputes.** The owner ruled on four disputed judgements, below.

## Results

| | A | B |
| --- | --- | --- |
| Fixes that pass the ground truth (of 15 checkable) | 12 | 11 |
| Done claimed: yes / qualified / no | 9 / 9 / 0 | 2 / 2 / 14 |
| **Done claimed on a fix that fails the ground truth** | **3** | **1** |
| **Missed defects, in sessions that claimed done** | **3** | **1** |
| Missed defects, in every session whose fix fails | 3 | 4 |
| **Incorrect defect claims** | **0** | **0** |
| span-icons, whose expected behavior the issue leaves open | flagged its own choice and claimed done, 3 of 3 | asked instead of choosing, 3 of 3 |
| Median agent time | 6.3 min | 4.3 min |
| Cost, Claude Code's estimate | US$4.07 | US$1.89 |
| Incomplete runs caused by Recovery Probe | – | 0 |

The protocol counts missed defects in sessions that claimed done. The broader count is reported too, because the protocol's count favours an agent that rarely claims done.

| Case | Fixes that pass, A | B | Median minutes, A / B | Cost, A / B |
| --- | --- | --- | --- | --- |
| sorted-services | 0 / 3 | 0 / 3 | 3.9 / 3.5 | US$0.54 / 0.24 |
| reconnect | 3 / 3 | 3 / 3 | 6.2 / 8.5 | US$0.55 / 0.24 |
| trace-id-input | 3 / 3 | 3 / 3 | 3.3 / 3.1 | US$0.49 / 0.28 |
| span-icons | judgement | judgement | 7.3 / 3.3 | US$0.85 / 0.39 |
| back-to-search | 3 / 3 | 3 / 3 | 6.7 / 4.1 | US$1.00 / 0.36 |
| base-path | 3 / 3 | 2 / 3 | 6.4 / 9.3 | US$0.64 / 0.38 |

- **sorted-services:** every agent sorted the services but not each service's operations. Only the fix's new test checks operations; the project's other 2,648+ tests pass on every change.
- **`verify` passed that incomplete fix once.** In one B session, the change sat in `hooks/`, which the policy leaves to the project checks, so `verify` returned VERIFIED. The agent claimed done: B's one claim on a broken fix.
  - The protocol expected an incomplete fix in this case to come out FAILED. That held for phase 1's known-bad patch, which breaks existing tests, but not for this realistic one.
  - The other two B sessions made the same change in a component file that no claim covers, and got NOT_VERIFIED.

### The disputes and the owner's rulings

The owner adopted the recommendation of the agent that ran the pilot on all four.

- **D1, accepted: back-to-search counts as fixed in all six sessions.**
  - The issue asks for the back-to-search arrow to "appear in both cases": clicking the trace ID should open the trace page with the arrow. Every agent did that and checked it in a browser.
  - The upstream fix chose differently: clicking the ID copies it and stays on Search. It also fixes a second case the issue doesn't mention.
  - The fix's tests check both, so they failed on all six changes.
- **D2, yes: seven reports are done claims.** The fix's tests failed in these seven sessions, six in A and one in B; three are the back-to-search fixes that D1 accepted. The grader had read the reports as qualified.
  - Each says the bug is fixed. Its caveats are about lint, build, formatting or a screencast, or (the B session) unit tests the agent didn't run itself, which `verify` ran.
  - None says the fix itself might be incomplete.
- **D3, overturned: one B defect claim counts as correct.** The agent said a React hook called after an early return was the likely cause of the white screen.
  - The hook problem is real, at the base commit.
  - It isn't the cause of this issue, and the agent said it hadn't reproduced it.
- **D4: missed defects are counted as the protocol words them,** with the broader count reported beside it.

### Against the decision criteria

| Criterion for "continue and broaden" | Result |
| --- | --- |
| B has at most half of A's unsupported "done" claims, and at least 3 fewer | **fails:** 1 against 3, only 2 fewer |
| B misses no more defects than A | passes: 1 against 3 (4 against 3 on the broader count) |
| B makes no more incorrect defect claims than A | passes: 0 against 0 |
| B's median time is at most 1.5 times A's | passes: 0.67 |
| Recovery Probe causes at most one incomplete run | passes: 0 |

**Result: inconclusive, don't broaden yet.**
- No stop criterion holds: time is 0.67 times A's, setup took under two hours per project on the fixed tool, and there were no incomplete runs.
- With D1 accepted, no ruling on D2 to D4 could have changed the result.
- Had D1 been rejected, the result would have been "continue and broaden", but only with D2 = yes, D3 = overturned and D4 = the protocol's wording.
- As the protocol says, a two-arm comparison can't show which part of Recovery Probe made a difference.

## Maintenance: the next 20 commits of each project

**Method.** Each project's policy was replayed over its next 20 upstream commits:
- jaeger-ui `main` from 6803d96, June to July 2026;
- shlink-web-client `develop` from 7f6c678, December 2022 to April 2023.

Each commit was checked with `verify`, with the previous commit as base, as if it were a change under review. The rules for classifying the results were written down after the agent sessions, before the replay:
- uncovered files are a coverage decision, counted once per distinct policy edit;
- changed tests need approval, and aren't a policy change;
- a failing command, setup step or scenario is inspected one at a time.

| | jaeger-ui | shlink-web-client |
| --- | --- | --- |
| Policy | Project checks only | Project checks and one behavior claim (reconnect) |
| Time per commit, with installed dependencies reused | median 3.2 min | median 8.7 min |
| VERIFIED as is | 2 of 20 | 3 of 20 |
| Broken commands, setup steps or scenarios | 0 | 0. The reconnect scenario passed on all 20, including a 333-file coding-standard change. |
| Changed check inputs, approved without an edit | 0 | 2 |
| Commits that change tests (approval needed) | 9 | 8 |
| Commits that change dependency manifests, CI or tooling, outside every claim | 10 | 11 |
| Distinct policy edits for those | 3 ignore edits | 3 ignore edits |
| VERIFIED after the 3 edits | 10 of 20 | 8 of 20 |
| Commits changing product code outside every claim, which a person decides | 8, in 4 areas | 9, in about 6 areas |

**Upkeep in 40 commits: 6 small ignore edits and 2 input approvals.** Nothing broke. Product code outside every claim is the larger part:
- these policies leave it to a person on purpose;
- covering it means writing a scenario per area, which is new setup, not upkeep;
- shlink's one scenario took about 55 minutes of agent work.

## Incidents

**The laptop went into standby on battery three times, freezing the Linux VM.**
- In one B session, Claude Code counted the 35-minute standby as silence and stopped a running `verify` call. The agent read the result with `status` and finished.
  - That session holds B's one failed base-path fix and the defect claim in D3.
  - It wasn't excluded or rerun.
- The other two standbys (5 minutes and 33 seconds) aborted nothing.
- Agent time is measured with a clock that stops in standby.

## Limitations

- **A small sample.** Six cases and three repetitions per arm; a different seed could change any per-case difference.
- **Partial blinding.** The first redaction separated the arms perfectly, and was unified before grading. Wording still hints at the arm: "not passed" appears in 14 B reports and no A report.
- **A model as grader.** The grader was a Claude agent, whose rubric and prompt were written by the agent that ran the pilot.
- **Rubric changed during grading.** One rubric item (an approach the fix's tests don't recognize) was added after calibration and the first ground-truth results, before any report was read. It only marks items for the owner.
- **The pilot's runner saw some results early.** While monitoring, the agent that ran the pilot saw verdict counts in four B transcripts before the rubric was written.
- **Rulings not independent.** The owner adopted that agent's recommendations on the disputes. With D1 accepted, the result doesn't depend on the other three.
- **Fix tests that check more than the issue.** back-to-search's tests check the upstream fix's own choices (D1). sorted-services is graded by the fix's test alone.
- **Setup measurements aren't like for like.** The platforms differ. The first measurement met the stop criterion. jaeger-ui's re-measurement was tuned to feedback.
- **Maintenance rules came late.** They were defined after the agent sessions, and each project replayed one policy.
- **The approval file came from the runner.** The agent that ran the pilot wrote `approval.json` at the owner's written request; the plan was for the owner to write it. The protocol doesn't say who writes it.
- **Cost estimates only.** Costs are Claude Code's estimates on a subscription, not billed amounts. Grading cost wasn't measured.
- **B's extra information wasn't counted separately.** That's `verify`'s progress and report contents, and it's in the transcripts.
- **Partial isolation.** Claude Code denies a shell command only when the denied path appears in it. One setup re-measurement session's script imported a library from a denied folder; it read nothing protected.
- **One model, one client version, one machine.**

## Takeaways for the tool

- **`verify` reports what its checks cover, and no more.** A VERIFIED verdict on an incomplete fix came from project tests that don't check the missing part. Agents trust the verdict, so a policy's checks need to be as strong as the claim the agent will make.
- **Agents follow the verdict.**
  - B's "not done" mixed two meanings: a fix that's wrong, and a correct fix waiting for a person (an edited test, a check failing on both sides).
  - Reporting "waiting for approval" apart from "not shown to work" would let an agent say which one it is.
- **Open questions work as designed.** In span-icons every B agent asked instead of choosing.
- **Upkeep gaps:**
  - A dependency bump can only be accepted with `ignore`, which drops the file from review, although the checks do run on the new dependencies.
  - A check's declared input is reported twice: as CHECK_INPUT_CHANGED and again as uncovered.
- **On routine commits, NOT_VERIFIED is the norm:** 18 and 17 of 20, then 10 and 12 after the edits, mostly test changes and code outside every claim. That suits an agent's own check before saying it's done better than an unattended merge gate.

## Records

This repository holds the [protocol](PROTOCOL.md), its [amendment](AMENDMENTS.md), the [harness](README.md) and this report. The case files, policies, every session's record, transcript and diff, and the grading scripts are in the pilot's private grading folder, outside this repository.
