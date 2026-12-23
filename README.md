# Night Shift

Overnight tech-debt crew for the [WeMakeDevs Night Shift hackathon](https://www.wemakedevs.org/hackathons/nightshift).

This repository implements a Night Shift crew that scouts SonarCloud issues, triages them conservatively, and orchestrates the workflow with Omega. Tirion is wired in for isolated fixture fixes. Checkpoints are saved to disk so an interrupted Omega run can resume completed workflow progress. Run logs are written to `runs/`.

The target application lives in a separate public repo:

- Target: [swapnachoudhary43/night-shift-ledger](https://github.com/swapnachoudhary43/night-shift-ledger)

Live modification of `night-shift-ledger` is disabled and not authorized. Live Tirion fixing is also disabled and not authorized. Pull requests and merges are not implemented. Watch mode is implemented. This README does not claim that a completed six-hour unattended run has been recorded.

## Architecture and project structure

- `src/config.js`: Configuration loading and validation with robust environment variable parsing.
- `src/logger.js`: Structured timestamped JSONL logging (`runs/`).
- `src/safe-path.js`: Resolves untrusted paths to absolute paths and rejects traversal, unexpected absolute paths, and symlink escapes outside the approved base directory.
- `src/checkpoint.js`: Persistent per-issue workflow checkpoints with atomic file writes (temp file + rename) and safe resume-state loading (`state/`). Checkpoint directories must resolve inside the project working directory.
- `src/scout.js`: SonarCloud Scout integrating authenticated SonarQube Cloud Web API queries (`GET /api/issues/search`), pagination, normalized issue records (`key`, `rule`, `severity`, `component`, `message`, `type`, `status`), robust error handling, and persistent atomic issue queue management under `state/` preserving existing triage statuses.
- `src/triage.js`: Triage Agent implementing conservative deterministic issue classification (`safe` vs `needs-human`). CRITICAL/BLOCKER, security issues, sensitive paths, eval/dynamic execution, and uncertain cases are `needs-human`. A `MINOR` or `INFO` severity is necessary for a `safe` result, and additional safety checks still apply.
- `src/pipeline.js`: Scout -> Triage workflow. Saves a pipeline checkpoint after Scout and again after Triage, and skips issues that are already triaged.
- `src/omega-orchestrator.js`: Official `@future-agi/omega-core` workflow. Registers Scout, Triage, safety-boundary, fixer, and verification/reporting tools, saves Omega checkpoints after each superstep, and resumes an unfinished run with `AgentWorkflowRunner.resume`.
- `src/tirion-fixer.js`: Tirion CLI adapter. Invokes the installed `tirion` subprocess only after a persisted `safe` triage result and a fresh safety recheck.
- `src/fix-verifier.js`: After a Tirion attempt, runs the fixture test command, inspects the working-tree diff, and refuses to treat a process exit as proof that an issue is fixed.
- `src/sonar-verifier.js`: SonarCloud verification. Retrieves the latest analysis and quality-gate status, distinguishes `OK`, `ERROR`, `NONE`, stale, and unavailable states, and never treats HTTP 200 or a green gate as proof that an issue is fixed.
- `src/run-report.js`: Machine-readable JSON and human-readable text run reports with secret redaction.
- `src/watch-runner.js`: Six-hour watch mode. Repeats genuine Omega cycles, persists `state/watch-session.json`, holds an exclusive lock, retries transient SonarCloud failures, and writes `runs/watch-report-*.json` plus `runs/watch-report-*.txt`.
- `src/index.js`: Main entry point. Default `npm start` runs Scout -> Triage. `--scout`, `--triage`, and `--omega` run one path. `--watch` starts watch mode.
- `tests/`: Automated unit and integration tests covering configuration, logging, checkpoints, Scout, Triage, the Scout -> Triage pipeline, the Omega workflow, the Tirion fixer, SonarCloud verification, reporting, and watch mode.

## Safety, triage, and Tirion

Omega runs Scout, then Triage, then a safety boundary, then the fixer. Only issues with persisted `triageStatus === "safe"` that still classify as safe may enter the fixer. CRITICAL/BLOCKER issues, vulnerabilities, security hotspots, sensitive paths, uncertain classifications, and the real ledger `javascript:S1523` eval issue stay `needs-human` and are never passed to Tirion. Tirion cannot reclassify an issue as safe.

Classification is conservative. `MINOR` or `INFO` severity is required before an issue can be `safe`. That severity alone does not make an issue safe. The classifier also requires a known issue type, a file path, a non-sensitive path, and no security, eval, injection, authentication, or secret keywords. Missing metadata and other uncertain cases stay `needs-human`. For example, a `MINOR` eval issue remains `needs-human`.

The installed Tirion CLI is invoked as a subprocess:

```bash
tirion --cd <workspace> --mode build --access workspace --prompt-permission-mode fail-on-ask --prompt "<issue-specific prompt>" --format result-json --timeout <seconds> --quiet --ephemeral
```

A successful Tirion exit is not treated as a fix. The verifier runs the fixture tests and checks the diff. Failed tests, an empty diff, unexpected files, timeout, or a non-zero exit become `failed`, `timed_out`, or `needs_human`. If a fix was interrupted (`fixerStatus: in_progress`) the next run marks it `needs_human` and does not retry.

The Omega command and watch mode keep `liveFixingAuthorized` false. Live ledger modification and live Tirion fixing are disabled and not authorized. Isolated fixture tests may exercise the Tirion adapter against a local fixture workspace. The real `night-shift-ledger` repository has not been modified.

## Omega resume limitation

Omega checkpoints preserve completed workflow progress, so a restarted run can continue from saved step state. The installed Omega runtime may not have a durable tool-call journal. If a crash happens during an external tool call, that call can be repeated during resume. Resume preserves completed workflow progress. It does not provide exactly-once execution of external tool calls.

## SonarCloud verification and reporting

Omega runs a verification and reporting stage after the fixer. Each issue records the fixer outcome, test results, changed files, and fresh SonarCloud issue data when it is available. Results are persisted on the issue checkpoint as `fixed_and_verified`, `fix_attempted_unverified`, `failed`, or `needs_human`. A completed verification for the same analysis is not repeated. If SonarCloud cannot be reached, the result is `UNAVAILABLE` and is never reported as passed.

A green quality gate does not mark an issue fixed. An issue is `fixed_and_verified` only when fresh issue data confirms that it is resolved.

The two SonarCloud projects stay separate:

- `SONAR_PROJECT_KEY` is the target application project for `swapnachoudhary43/night-shift-ledger`. Scout, triage, and target verification use this key. The current local value is `swapnachoudhary43_night-shift-ledger`.
- `SONAR_SUBMISSION_PROJECT_KEY` is the optional submission project for this repository, `swapnachoudhary43/night-shift`. The hackathon quality gate is checked against that project's `main` branch (`SONAR_SUBMISSION_BRANCH=main`).

Do not reuse the ledger key for the submission repository. If `SONAR_SUBMISSION_PROJECT_KEY` is unset, submission-gate verification is reported as unavailable. This project does not invent a submission key or create a SonarCloud project. To enable the submission check, import `swapnachoudhary43/night-shift` into SonarQube Cloud if needed, then set `SONAR_SUBMISSION_PROJECT_KEY` in local `.env` to that project's key.

Verification uses these documented SonarCloud APIs:

- `GET /api/project_analyses/search` with `project`, `branch`, `ps=1`, and `organization` when configured. Fields used: `analyses[].key`, `analyses[].date`, `analyses[].revision`.
- `GET /api/qualitygates/project_status` with `projectKey`, `branch`, `analysisId`, and `organization` when configured. Fields used: `projectStatus.status`, `projectStatus.conditions`.
- `GET /api/issues/search` with `issues`, `componentKeys`, `ps=1`, and `organization` when configured. Fields used: `issues[].key`, `issues[].status`, `issues[].issueStatus`, `issues[].resolution`, `issues[].project`.

Reports are written to `runs/report-*.json` and `runs/report-*.txt`. Tokens and other secrets are redacted. Custom checkpoint and report directories are allowed only when they resolve inside the project working directory. Path checks use `realpath` on existing path prefixes; a remaining limitation is a race between that check and the later filesystem operation.

## Tests

Automated tests use mocked SonarCloud HTTP responses and mocked Tirion subprocesses where those external integrations apply. Tests write only to local test directories and fixtures. They do not modify the real `night-shift-ledger` repository.

## Setup and requirements

- Node.js 22.18 or later
- Tirion, connected to Google Gemini, for isolated fixture fixing
- Omega (`@future-agi/omega-core`)
- A public GitHub repo imported into SonarQube Cloud

1. Copy `.env.example` to `.env` and fill in local values (including `SONAR_TOKEN`, `SONAR_PROJECT_KEY`, and `TARGET_REPO`). Set `SONAR_SUBMISSION_PROJECT_KEY` only after the submission SonarCloud project is known. Do not commit secrets.
2. Install dependencies:

   ```bash
   npm install
   ```

3. Run tests:

   ```bash
   npm test
   ```

4. Run the Scout -> Triage pipeline:

   ```bash
   npm start
   ```

   Optional single stages:

   ```bash
   npm start -- --scout
   npm start -- --triage
   ```

   Omega-orchestrated Scout -> Triage -> safety boundary -> fixer -> verification and reporting, with checkpoint resume:

   ```bash
   npm start -- --omega
   ```

   Six-hour watch mode, which repeats genuine Omega cycles against SonarCloud:

   ```bash
   npm start -- --watch
   ```

## Watch mode

Watch mode is implemented. A completed six-hour unattended run is not claimed here.

Watch mode defaults to a duration of 21,600,000 ms (6 hours) and a poll interval of 900,000 ms (15 minutes). Live intervals shorter than 300,000 ms (5 minutes) are raised to that minimum. Optional environment variables `WATCH_DURATION_MS` and `WATCH_INTERVAL_MS` override the defaults. The session checkpoint is `state/watch-session.json`. The exclusive lock is `state/watch-session.lock`. Session logs stay in `runs/run-*.jsonl`. The final report is written to `runs/watch-report-<timestamp>.json` and `runs/watch-report-<timestamp>.txt`.

Watch lock behavior:

- A lock whose PID belongs to a live process prevents another watch process from starting. That live lock is never removed by a second starter.
- A malformed, empty, truncated, or unreadable lock file is treated as occupied. Watch mode does not delete it. Investigate `state/watch-session.lock` manually before starting again.
- A stale lock that belongs to a dead process can be recovered. Recovery claims the stale lock, confirms the recorded PID is still dead, and then creates a new exclusive lock. Two concurrent recoveries cannot both keep the same lock.

If watch mode restarts while a session is `running` or `interrupted` and the planned end time has not passed, it resumes the remaining duration and continues from the saved cycle counters. An unfinished Omega workflow is resumed before a new cycle starts. If the current open cycle already has a finished Omega checkpoint for that cycle, watch mode recovers the completed Omega result from the checkpoint and records the cycle without running Omega again and without a fresh Scout fetch. If the planned end has already passed and no completed status was persisted, the session is marked `interrupted`. Elapsed time is never treated as successful completion.

`SIGINT` or `SIGTERM` stops new cycles, lets an active Omega operation finish or fail, cancels any pending retry or backoff, persists the session, and records an early shutdown as `interrupted`. The session deadline also cancels pending retries and backoff. Watch mode does not launch another Omega attempt after shutdown or after the planned end time. An incomplete cycle interrupted this way is recorded as `interrupted` or `failed`, never as successful.

Watch mode keeps live Tirion fixing disabled. Live ledger modifications remain disabled and not authorized.

## License

Apache-2.0
