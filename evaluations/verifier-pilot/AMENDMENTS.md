# Verifier pilot: amendments

Changes to [PROTOCOL.md](PROTOCOL.md) that the owner approved after the protocol was fixed. Each one is committed here before any of the work it governs. None of them changes the decision criteria.

## Setup effort is measured again, on the fixed tool

**Approved by the owner on 2026-11-27, before any re-measurement or agent session.**

**Why.** The protocol measures setup effort, the time to write each project's policy, once. That measurement was taken while the cases were being prepared. It included finding Recovery Probe bugs that the policies ran into, which are fixed now. For one of the two projects, it came to more than two hours, which meets the stop criterion. Measuring only that project again would be selective, so both projects are measured again, under a rule written down before either measurement.

**The rule:**

- **Who:** a fresh agent session, with the pilot's model (`claude-sonnet-5-5`). It has the same agent settings as an arm B session, Recovery Probe's MCP server included, except for the time limit below.
- **Which code:** Recovery Probe's `main`, after the change that lets `verify` reuse installed dependencies has merged. The report records the commit.
- **Starting point:** the buggy commit of each of the project's cases.
- **What the session gets:**
  - Recovery Probe's public documentation;
  - the same plain-language commands and claims that arm A receives.
- **What it doesn't get:**
  - the existing policy files;
  - the private grading folder;
  - the notes and logs from the first measurement.
- **What's timed:** the wall-clock time from the session's start until the project's policy passes `self-check`, and phase 1 for the project's cases.
- **Time box:** three hours per project. A session that reaches it is recorded as "more than three hours".
- **The stop criterion doesn't change:** writing a policy takes more than two hours per project. If either new measurement is more than two hours, the pilot stops on setup effort, and no agent sessions run.
- **Reporting:** the report gives both measurements for each project, and says that the first one met the stop criterion.

**Approved to run by the owner on 2026-11-30,** in writing to the agent that runs the pilot. `approval.json` doesn't approve this measurement; it approves only the agent sessions.

- **Budget:** two sessions, one per project, at most US$20 each and US$40 in total, accounted separately from the agent sessions' budget. A session that reaches US$20 before its policy passes `self-check` and phase 1 is stopped and recorded as "not finished within budget", with the time reached. That counts neither as a pass nor as a stop on setup effort; the owner decides what follows.
- **Platform:** the re-measurement runs on Linux; the first measurement ran on Windows. The report states this difference.
- **Tools:** the session runs Recovery Probe from the recorded commit, through its MCP server and a `recovery-probe` command.
- **Phase 1 without the grading folder:** phase 1's expected verdicts depend on policy choices that arm A's text doesn't state, such as which folders the project checks alone cover. So when the session says its policies are done, the agent running the pilot runs `self-check` and phase 1 on them. For each patch whose result doesn't match, it resumes the same session with one line: what the patch does, in plain words, the verdict phase 1 expects, and what `verify` said. The session never gets the patches, the existing policies or the notes. The clock keeps running through phase 1 and every resume, within the time box and the budget.
