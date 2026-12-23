import test from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { loadConfig } from '../src/config.js';
import { parseCliMode } from '../src/index.js';
import { CheckpointManager } from '../src/checkpoint.js';
import { Logger } from '../src/logger.js';
import { OmegaOrchestrator, readSavedOmegaCheckpoint } from '../src/omega-orchestrator.js';
import {
  DEFAULT_WATCH_DURATION_MS,
  DEFAULT_WATCH_INTERVAL_MS,
  DEFAULT_WATCH_LOCK_PATH,
  MIN_LIVE_WATCH_INTERVAL_MS,
  WatchRunner,
  readWatchSession,
  resolveWatchTiming
} from '../src/watch-runner.js';
import { createSonarMockFetch } from './sonar-mock.js';

const EVAL_ISSUE = {
  key: 'AaKfdiBFyhlVb78TS2Su',
  rule: 'javascript:S1523',
  severity: 'CRITICAL',
  component: 'swapnachoudhary43_night-shift-ledger:src/report.js',
  message: 'Make sure that this dynamic injection or execution of code is safe.',
  type: 'VULNERABILITY',
  status: 'OPEN'
};

const SAFE_ISSUE = {
  key: 'ISSUE-SAFE-WATCH',
  rule: 'javascript:S1481',
  severity: 'MINOR',
  component: 'swapnachoudhary43_night-shift-ledger:src/notes.js',
  message: 'Unused local variable x',
  type: 'CODE_SMELL',
  status: 'OPEN'
};

function createFakeClock(start = Date.parse('2026-12-23T00:00:00.000Z')) {
  let current = start;
  return {
    now: () => current,
    sleep: async (ms) => {
      current += ms;
    },
    advance: (ms) => {
      current += ms;
    }
  };
}

function makeDir(name) {
  const dir = path.join('state', `test-watch-${name}-${Date.now()}-${Math.random().toString(16).slice(2)}`);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function baseConfig(extra = {}) {
  return {
    TARGET_REPO: 'swapnachoudhary43/night-shift-ledger',
    SONAR_TOKEN: 'test-token',
    SONAR_PROJECT_KEY: 'swapnachoudhary43_night-shift-ledger',
    SONAR_ORGANIZATION: 'swapnachoudhary43',
    ...extra
  };
}

function createWatchHarness(dir, extra = {}) {
  const clock = extra.clock || createFakeClock();
  const logger = extra.logger || new Logger({ logDir: path.join(dir, 'logs'), consoleEnabled: false });
  const checkpointMgr = extra.checkpointMgr || new CheckpointManager({ stateDir: dir });
  const fetchCalls = extra.fetchCalls || [];
  const fetchImpl = extra.fetchImpl || (async (url) => {
    fetchCalls.push(url);
    return createSonarMockFetch({
      issues: extra.issues || [EVAL_ISSUE, SAFE_ISSUE],
      gateStatus: 'NONE'
    })(url);
  });
  const orchestrator = extra.orchestrator || new OmegaOrchestrator({
    config: extra.config || baseConfig(),
    logger,
    checkpointMgr,
    checkpointPath: path.join(dir, 'omega-workflow-checkpoint.json'),
    callLogPath: path.join(dir, 'calls.jsonl'),
    fetchImpl,
    reportDir: path.join(dir, 'reports'),
    liveFixingAuthorized: false
  });
  const runner = new WatchRunner({
    config: extra.config || baseConfig(),
    logger,
    checkpointMgr,
    orchestrator,
    fetchImpl,
    sessionPath: path.join(dir, 'watch-session.json'),
    lockPath: path.join(dir, 'watch-session.lock'),
    omegaCheckpointPath: path.join(dir, 'omega-workflow-checkpoint.json'),
    reportDir: path.join(dir, 'reports'),
    durationMs: extra.durationMs ?? 40,
    intervalMs: extra.intervalMs ?? 15,
    allowShortInterval: true,
    handleSignals: extra.handleSignals ?? false,
    now: clock.now,
    sleepImpl: extra.sleepImpl || clock.sleep,
    retryDelaysMs: extra.retryDelaysMs || [5, 15, 45],
    maxAttempts: extra.maxAttempts || 3
  });
  return { runner, clock, logger, checkpointMgr, orchestrator, fetchCalls, dir };
}

function scoutFetchCount(urls) {
  return urls.filter((url) => {
    const parsed = new URL(url);
    return parsed.pathname.endsWith('/issues/search') && !parsed.searchParams.get('issues');
  }).length;
}

test('Watch defaults are six hours and a fifteen-minute interval', () => {
  const timing = resolveWatchTiming({});
  assert.strictEqual(timing.durationMs, 21_600_000);
  assert.strictEqual(timing.intervalMs, 900_000);
  assert.strictEqual(DEFAULT_WATCH_DURATION_MS, 21_600_000);
  assert.strictEqual(DEFAULT_WATCH_INTERVAL_MS, 900_000);

  const config = loadConfig({
    TARGET_REPO: 'swapnachoudhary43/night-shift-ledger',
    SONAR_TOKEN: 'test-token',
    SONAR_PROJECT_KEY: 'swapnachoudhary43_night-shift-ledger'
  });
  assert.strictEqual(Number(config.WATCH_DURATION_MS), 21_600_000);
  assert.strictEqual(Number(config.WATCH_INTERVAL_MS), 900_000);

  const clamped = resolveWatchTiming({ WATCH_INTERVAL_MS: 1000 });
  assert.strictEqual(clamped.intervalMs, MIN_LIVE_WATCH_INTERVAL_MS);
});

test('Watch duration and interval are configurable', () => {
  const timing = resolveWatchTiming({
    WATCH_DURATION_MS: '123456',
    WATCH_INTERVAL_MS: '450000'
  });
  assert.strictEqual(timing.durationMs, 123456);
  assert.strictEqual(timing.intervalMs, 450000);

  const shortAllowed = resolveWatchTiming(
    { WATCH_INTERVAL_MS: 25 },
    { allowShortInterval: true }
  );
  assert.strictEqual(shortAllowed.intervalMs, 25);
});

test('Watch runner executes a short injected-clock session', async () => {
  const dir = makeDir('short');
  const { runner, logger, clock } = createWatchHarness(dir, {
    durationMs: 40,
    intervalMs: 15
  });

  const session = await runner.run();
  assert.strictEqual(session.status, 'completed');
  assert.ok(session.cycleCount >= 1);
  assert.strictEqual(session.successfulCycles, session.cycleCount);
  assert.strictEqual(session.failedCycles, 0);
  assert.ok(session.startedAt);
  assert.ok(session.plannedEndAt);
  assert.ok(session.endedAt);
  assert.ok(clock.now() >= Date.parse(session.plannedEndAt));
  assert.strictEqual(session.liveFixingAuthorized, false);
  assert.ok(fs.existsSync(runner.lastReportPaths.jsonPath));
  assert.ok(fs.existsSync(runner.lastReportPaths.textPath));
  assert.ok(!fs.existsSync(path.join(dir, 'watch-session.lock')));

  await logger.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('A new watch cycle performs a fresh Scout fetch', async () => {
  const dir = makeDir('fresh-scout');
  const fetchCalls = [];
  const { runner, logger } = createWatchHarness(dir, {
    durationMs: 20,
    intervalMs: 15,
    fetchCalls
  });

  const session = await runner.run();
  assert.strictEqual(session.status, 'completed');
  assert.ok(session.cycleCount >= 2);
  assert.ok(scoutFetchCount(fetchCalls) >= 2);

  await logger.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('Watch mode resumes an unfinished Omega workflow', async () => {
  const dir = path.join('state', `test-omega-crash-${Date.now()}`);
  fs.mkdirSync(dir, { recursive: true });
  const childScript = fileURLToPath(new URL('./omega-crash-child.js', import.meta.url));
  const child = spawn(process.execPath, [childScript, dir], { stdio: 'ignore' });
  const exited = new Promise((resolveExit) => child.once('exit', (code, signal) => resolveExit({ code, signal })));

  const started = Date.now();
  while (!fs.existsSync(path.join(dir, 'calls.jsonl')) || !fs.readFileSync(path.join(dir, 'calls.jsonl'), 'utf8').includes('triage_issues')) {
    if (child.exitCode !== null || Date.now() - started > 30000) {
      throw new Error('Omega crash child never reached triage');
    }
    await new Promise((resolveWait) => setTimeout(resolveWait, 25));
  }

  child.kill('SIGKILL');
  await exited;

  const saved = readSavedOmegaCheckpoint(path.join(dir, 'omega-workflow-checkpoint.json'));
  assert.ok(saved);
  assert.notStrictEqual(saved.checkpoint.phase, 'finished');

  const { runner, logger } = createWatchHarness(dir, {
    durationMs: 10,
    intervalMs: 10
  });
  const session = await runner.run();
  assert.strictEqual(session.status, 'completed');
  assert.ok(session.cycles[0].resumed);
  const calls = fs.readFileSync(path.join(dir, 'calls.jsonl'), 'utf8')
    .trim()
    .split(/\r?\n/)
    .map((line) => JSON.parse(line).name);
  assert.strictEqual(calls.filter((name) => name === 'scout_issues').length, 1);

  await logger.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('Completed issue checkpoints prevent duplicate watch work', async () => {
  const dir = makeDir('skip');
  const { runner, logger, checkpointMgr } = createWatchHarness(dir, {
    durationMs: 20,
    intervalMs: 15
  });

  const session = await runner.run();
  assert.ok(session.cycleCount >= 2);
  const evalCheckpoint = checkpointMgr.loadCheckpoint(EVAL_ISSUE.key);
  const firstTriagedAt = evalCheckpoint.triagedAt;
  assert.strictEqual(evalCheckpoint.triageStatus, 'needs-human');

  const second = checkpointMgr.loadCheckpoint(EVAL_ISSUE.key);
  assert.strictEqual(second.triagedAt, firstTriagedAt);
  assert.ok(session.cycles.every((cycle) => cycle.status === 'succeeded'));

  await logger.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('Transient failures use bounded retry and backoff', async () => {
  const dir = makeDir('retry');
  const delays = [];
  const clock = createFakeClock();
  let attempts = 0;
  const orchestrator = {
    liveFixingAuthorized: false,
    fixer: { liveFixingAuthorized: false },
    lastStageOutputs: {},
    checkpointPath: path.join(dir, 'omega-workflow-checkpoint.json'),
    async run() {
      attempts += 1;
      if (attempts < 3) {
        throw new Error('Network failure while connecting to SonarCloud API: socket hang up');
      }
      return {
        status: 'succeeded',
        workflowRunId: `run-${attempts}`,
        resumed: false,
        output: { report: { scout: { total: 1, added: 1, updated: 0 }, qualityGate: { submission: 'NONE', target: 'NONE' } } }
      };
    }
  };
  const { runner, logger } = createWatchHarness(dir, {
    durationMs: 25,
    intervalMs: 25,
    clock,
    orchestrator,
    retryDelaysMs: [5, 15, 45],
    sleepImpl: async (ms) => {
      delays.push(ms);
      await clock.sleep(ms);
    }
  });

  const session = await runner.run();
  assert.strictEqual(attempts, 3);
  assert.deepStrictEqual(
    runner.sleepLog.filter((entry) => entry.reason === 'retry-backoff').map((entry) => entry.ms),
    [5, 15]
  );
  assert.strictEqual(session.successfulCycles, 1);
  assert.strictEqual(session.status, 'completed');

  await logger.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('Fatal authentication or configuration failure stops the watch session', async () => {
  const authDir = makeDir('auth');
  const authOrchestrator = {
    liveFixingAuthorized: false,
    fixer: { liveFixingAuthorized: false },
    checkpointPath: path.join(authDir, 'omega-workflow-checkpoint.json'),
    async run() {
      throw new Error('SonarCloud API error: HTTP 401 Unauthorized - Invalid credentials');
    }
  };
  const auth = createWatchHarness(authDir, {
    durationMs: 40,
    intervalMs: 15,
    orchestrator: authOrchestrator
  });
  await assert.rejects(() => auth.runner.run(), /HTTP 401/);
  const authSession = readWatchSession(path.join(authDir, 'watch-session.json'));
  assert.strictEqual(authSession.status, 'failed');
  assert.strictEqual(authSession.successfulCycles, 0);
  assert.ok(!fs.existsSync(path.join(authDir, 'watch-session.lock')));
  await auth.logger.close();

  const configDir = makeDir('config');
  const configHarness = createWatchHarness(configDir, {
    config: { TARGET_REPO: 'swapnachoudhary43/night-shift-ledger' },
    durationMs: 40,
    intervalMs: 15
  });
  await assert.rejects(() => configHarness.runner.run(), /SONAR_TOKEN|SONAR_PROJECT_KEY|Invalid configuration/);
  assert.strictEqual(fs.existsSync(path.join(configDir, 'watch-session.json')), false);
  assert.ok(!fs.existsSync(path.join(configDir, 'watch-session.lock')));
  await configHarness.logger.close();

  fs.rmSync(authDir, { recursive: true, force: true });
  fs.rmSync(configDir, { recursive: true, force: true });
});

test('Exhausted retries record a failed cycle and a later cycle can succeed', async () => {
  const dir = makeDir('recover-cycle');
  let attempts = 0;
  const orchestrator = {
    liveFixingAuthorized: false,
    fixer: { liveFixingAuthorized: false },
    checkpointPath: path.join(dir, 'omega-workflow-checkpoint.json'),
    async run() {
      attempts += 1;
      if (attempts <= 3) {
        throw new Error('SonarCloud API error: HTTP 503 Service Unavailable');
      }
      return {
        status: 'succeeded',
        workflowRunId: `later-${attempts}`,
        resumed: false,
        output: { report: { scout: { total: 2, added: 0, updated: 2 }, qualityGate: { submission: 'NONE', target: 'ERROR' } } }
      };
    }
  };
  const { runner, logger } = createWatchHarness(dir, {
    durationMs: 80,
    intervalMs: 10,
    orchestrator
  });

  const session = await runner.run();
  assert.ok(session.failedCycles >= 1);
  assert.ok(session.successfulCycles >= 1);
  assert.strictEqual(session.cycles[0].status, 'failed');
  assert.ok(session.cycles.some((cycle) => cycle.status === 'succeeded'));
  assert.strictEqual(session.status, 'completed');

  await logger.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('SIGINT or SIGTERM style shutdown interrupts the watch session', async () => {
  const dir = makeDir('shutdown');
  const clock = createFakeClock();
  let runner;
  const orchestrator = {
    liveFixingAuthorized: false,
    fixer: { liveFixingAuthorized: false },
    checkpointPath: path.join(dir, 'omega-workflow-checkpoint.json'),
    async run() {
      runner.requestShutdown('SIGINT');
      return {
        status: 'succeeded',
        workflowRunId: 'shutdown-run',
        resumed: false,
        output: { report: { scout: { total: 1, added: 1, updated: 0 } } }
      };
    }
  };
  const harness = createWatchHarness(dir, {
    durationMs: 100,
    intervalMs: 20,
    clock,
    orchestrator
  });
  runner = harness.runner;

  const session = await runner.run();
  assert.strictEqual(session.status, 'interrupted');
  assert.strictEqual(session.cycleCount, 1);
  assert.strictEqual(session.successfulCycles, 1);
  assert.notStrictEqual(session.status, 'completed');
  assert.ok(!fs.existsSync(path.join(dir, 'watch-session.lock')));

  await harness.logger.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('An interrupted watch session can be recovered', async () => {
  const dir = makeDir('resume-session');
  const clock = createFakeClock();
  const startedAt = new Date(clock.now()).toISOString();
  const plannedEndAt = new Date(clock.now() + 40).toISOString();
  fs.writeFileSync(path.join(dir, 'watch-session.json'), `${JSON.stringify({
    startedAt,
    plannedEndAt,
    endedAt: new Date(clock.now()).toISOString(),
    durationMs: 40,
    intervalMs: 15,
    cycleCount: 1,
    successfulCycles: 1,
    failedCycles: 0,
    consecutiveFailures: 0,
    lastCycleStartedAt: startedAt,
    lastCycleEndedAt: startedAt,
    lastCycleStatus: 'succeeded',
    lastError: null,
    status: 'interrupted',
    pid: 1,
    workflowRunIds: ['prior-run'],
    cycles: [{ cycle: 1, status: 'succeeded', workflowRunId: 'prior-run' }],
    liveFixingAuthorized: false
  }, null, 2)}\n`);

  const { runner, logger } = createWatchHarness(dir, {
    durationMs: 40,
    intervalMs: 15,
    clock
  });
  const session = await runner.run();
  assert.strictEqual(session.startedAt, startedAt);
  assert.strictEqual(session.plannedEndAt, plannedEndAt);
  assert.ok(session.cycleCount > 1);
  assert.ok(session.workflowRunIds.includes('prior-run'));
  assert.strictEqual(session.status, 'completed');

  await logger.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('An expired running watch session becomes interrupted, not completed', async () => {
  const dir = makeDir('expired');
  const clock = createFakeClock();
  const startedAt = new Date(clock.now() - 100).toISOString();
  const plannedEndAt = new Date(clock.now() - 10).toISOString();
  fs.writeFileSync(path.join(dir, 'watch-session.json'), `${JSON.stringify({
    startedAt,
    plannedEndAt,
    endedAt: null,
    durationMs: 90,
    intervalMs: 15,
    cycleCount: 3,
    successfulCycles: 3,
    failedCycles: 0,
    consecutiveFailures: 0,
    lastCycleStatus: 'succeeded',
    status: 'running',
    pid: 999999,
    workflowRunIds: ['old-1', 'old-2', 'old-3'],
    cycles: []
  }, null, 2)}\n`);

  const { runner, logger } = createWatchHarness(dir, {
    durationMs: 40,
    intervalMs: 15,
    clock
  });
  const session = await runner.run();
  assert.strictEqual(session.status, 'interrupted');
  assert.notStrictEqual(session.status, 'completed');
  assert.strictEqual(session.cycleCount, 3);
  assert.strictEqual(session.startedAt, startedAt);

  await logger.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('Exclusive watch lock prevents concurrent processes', async () => {
  const dir = makeDir('lock');
  const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], { stdio: 'ignore' });
  try {
    fs.writeFileSync(path.join(dir, 'watch-session.lock'), `${JSON.stringify({
      pid: child.pid,
      createdAt: new Date().toISOString()
    }, null, 2)}\n`);
    const { runner, logger } = createWatchHarness(dir, {
      durationMs: 10,
      intervalMs: 10
    });
    await assert.rejects(() => runner.run(), /already running/);
    assert.ok(fs.existsSync(path.join(dir, 'watch-session.lock')));
    await logger.close();
  } finally {
    child.kill('SIGTERM');
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Watch lock is released after normal shutdown and errors', async () => {
  const okDir = makeDir('unlock-ok');
  const ok = createWatchHarness(okDir, { durationMs: 10, intervalMs: 10 });
  await ok.runner.run();
  assert.ok(!fs.existsSync(path.join(okDir, 'watch-session.lock')));
  await ok.logger.close();

  const errDir = makeDir('unlock-err');
  const failing = {
    liveFixingAuthorized: false,
    fixer: { liveFixingAuthorized: false },
    checkpointPath: path.join(errDir, 'omega-workflow-checkpoint.json'),
    async run() {
      throw new Error('SonarCloud authentication failed: HTTP 403');
    }
  };
  const err = createWatchHarness(errDir, {
    durationMs: 10,
    intervalMs: 10,
    orchestrator: failing
  });
  await assert.rejects(() => err.runner.run(), /HTTP 403/);
  assert.ok(!fs.existsSync(path.join(errDir, 'watch-session.lock')));
  await err.logger.close();

  fs.rmSync(okDir, { recursive: true, force: true });
  fs.rmSync(errDir, { recursive: true, force: true });
});

test('Existing default CLI behaviour remains unchanged', () => {
  assert.strictEqual(parseCliMode([]), 'pipeline');
  assert.strictEqual(parseCliMode(['--scout']), 'scout');
  assert.strictEqual(parseCliMode(['scout']), 'scout');
  assert.strictEqual(parseCliMode(['--triage']), 'triage');
  assert.strictEqual(parseCliMode(['--omega']), 'omega');
  assert.strictEqual(parseCliMode(['--watch']), 'watch');
});

test('Watch invocations keep liveFixingAuthorized false', async () => {
  const dir = makeDir('live-fix');
  const { runner, logger, orchestrator } = createWatchHarness(dir, {
    durationMs: 10,
    intervalMs: 10
  });
  assert.strictEqual(runner.liveFixingAuthorized, false);
  assert.strictEqual(orchestrator.fixer.liveFixingAuthorized, false);
  const session = await runner.run();
  assert.strictEqual(session.liveFixingAuthorized, false);
  assert.strictEqual(orchestrator.fixer.liveFixingAuthorized, false);
  assert.ok(session.cycles.every((cycle) => cycle.status === 'succeeded'));

  await logger.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('Malformed and empty watch locks are treated as occupied and are not deleted', async () => {
  for (const [name, contents] of [['malformed', '{'], ['empty', ''], ['truncated', '{"pid":']]) {
    const dir = makeDir(`lock-${name}`);
    const lockPath = path.join(dir, 'watch-session.lock');
    fs.writeFileSync(lockPath, contents);
    const { runner, logger } = createWatchHarness(dir, { durationMs: 10, intervalMs: 10 });
    await assert.rejects(() => runner.run(), /occupied|already running/);
    assert.strictEqual(fs.readFileSync(lockPath, 'utf8'), contents);
    await logger.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('A live PID lock is never removed and a stale PID lock can be recovered', async () => {
  const liveDir = makeDir('lock-live');
  const liveChild = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], { stdio: 'ignore' });
  try {
    fs.writeFileSync(path.join(liveDir, 'watch-session.lock'), `${JSON.stringify({
      pid: liveChild.pid,
      ownerToken: 'live-owner',
      createdAt: new Date().toISOString()
    }, null, 2)}\n`);
    const live = createWatchHarness(liveDir, { durationMs: 10, intervalMs: 10 });
    await assert.rejects(() => live.runner.run(), /already running/);
    assert.strictEqual(JSON.parse(fs.readFileSync(path.join(liveDir, 'watch-session.lock'), 'utf8')).pid, liveChild.pid);
    await live.logger.close();
  } finally {
    liveChild.kill('SIGTERM');
    fs.rmSync(liveDir, { recursive: true, force: true });
  }

  const staleDir = makeDir('lock-stale');
  const deadChild = spawn(process.execPath, ['-e', 'process.exit(0)'], { stdio: 'ignore' });
  const deadPid = deadChild.pid;
  await new Promise((resolve) => deadChild.once('exit', resolve));
  fs.writeFileSync(path.join(staleDir, 'watch-session.lock'), `${JSON.stringify({
    pid: deadPid,
    ownerToken: 'stale-owner',
    createdAt: new Date().toISOString()
  }, null, 2)}\n`);
  const stale = createWatchHarness(staleDir, { durationMs: 10, intervalMs: 10 });
  const session = await stale.runner.run();
  assert.strictEqual(session.status, 'completed');
  assert.ok(!fs.existsSync(path.join(staleDir, 'watch-session.lock')));
  await stale.logger.close();
  fs.rmSync(staleDir, { recursive: true, force: true });
});

test('Concurrent stale-lock recovery lets only one process claim the lock', async () => {
  const dir = makeDir('lock-race');
  const deadChild = spawn(process.execPath, ['-e', 'process.exit(0)'], { stdio: 'ignore' });
  const deadPid = deadChild.pid;
  await new Promise((resolve) => deadChild.once('exit', resolve));
  const lockPath = path.join(dir, 'watch-session.lock');
  fs.writeFileSync(lockPath, `${JSON.stringify({
    pid: deadPid,
    ownerToken: 'stale-race',
    createdAt: new Date().toISOString()
  }, null, 2)}\n`);

  const childScript = fileURLToPath(new URL('./watch-lock-child.js', import.meta.url));
  const resultA = path.join(dir, 'result-a.txt');
  const resultB = path.join(dir, 'result-b.txt');
  const childA = spawn(process.execPath, [childScript, lockPath, resultA], { stdio: 'ignore' });
  const childB = spawn(process.execPath, [childScript, lockPath, resultB], { stdio: 'ignore' });
  await Promise.all([
    new Promise((resolve) => childA.once('exit', resolve)),
    new Promise((resolve) => childB.once('exit', resolve))
  ]);

  const outcomes = [resultA, resultB].map((file) => fs.readFileSync(file, 'utf8').trim());
  assert.strictEqual(outcomes.filter((item) => item === 'acquired').length, 1);
  assert.strictEqual(outcomes.filter((item) => item.startsWith('blocked:')).length, 1);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('SIGINT during a failing cycle does not launch another Omega attempt', async () => {
  const dir = makeDir('sigint-fail');
  let attempts = 0;
  let runner;
  const orchestrator = {
    liveFixingAuthorized: false,
    fixer: { liveFixingAuthorized: false },
    checkpointPath: path.join(dir, 'omega-workflow-checkpoint.json'),
    async run() {
      attempts += 1;
      runner.requestShutdown('SIGINT');
      throw new Error('Network failure while connecting to SonarCloud API: socket hang up');
    }
  };
  const harness = createWatchHarness(dir, {
    durationMs: 40,
    intervalMs: 15,
    orchestrator
  });
  runner = harness.runner;
  const session = await runner.run();
  assert.strictEqual(attempts, 1);
  assert.strictEqual(session.successfulCycles, 0);
  assert.strictEqual(session.cycles[0].status, 'interrupted');
  assert.strictEqual(session.status, 'interrupted');
  await harness.logger.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('SIGTERM during a failing cycle does not launch another Omega attempt', async () => {
  const dir = makeDir('sigterm-fail');
  let attempts = 0;
  let runner;
  const orchestrator = {
    liveFixingAuthorized: false,
    fixer: { liveFixingAuthorized: false },
    checkpointPath: path.join(dir, 'omega-workflow-checkpoint.json'),
    async run() {
      attempts += 1;
      runner.requestShutdown('SIGTERM');
      throw new Error('SonarCloud API error: HTTP 503 Service Unavailable');
    }
  };
  const harness = createWatchHarness(dir, {
    durationMs: 40,
    intervalMs: 15,
    orchestrator
  });
  runner = harness.runner;
  const session = await runner.run();
  assert.strictEqual(attempts, 1);
  assert.strictEqual(session.successfulCycles, 0);
  assert.notStrictEqual(session.cycles[0].status, 'succeeded');
  assert.strictEqual(session.status, 'interrupted');
  await harness.logger.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('Deadline reached before retry prevents another Omega invocation', async () => {
  const dir = makeDir('deadline-retry');
  const clock = createFakeClock();
  let attempts = 0;
  const orchestrator = {
    liveFixingAuthorized: false,
    fixer: { liveFixingAuthorized: false },
    checkpointPath: path.join(dir, 'omega-workflow-checkpoint.json'),
    async run() {
      attempts += 1;
      clock.advance(20);
      throw new Error('Network failure while connecting to SonarCloud API: timeout');
    }
  };
  const { runner, logger } = createWatchHarness(dir, {
    durationMs: 10,
    intervalMs: 10,
    clock,
    orchestrator
  });
  const session = await runner.run();
  assert.strictEqual(attempts, 1);
  assert.strictEqual(session.successfulCycles, 0);
  assert.strictEqual(session.cycles[0].status, 'failed');
  assert.strictEqual(session.cycles[0].kind, 'deadline');
  await logger.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('Deadline reached during backoff prevents another Omega invocation', async () => {
  const dir = makeDir('deadline-backoff');
  const clock = createFakeClock();
  let attempts = 0;
  const orchestrator = {
    liveFixingAuthorized: false,
    fixer: { liveFixingAuthorized: false },
    checkpointPath: path.join(dir, 'omega-workflow-checkpoint.json'),
    async run() {
      attempts += 1;
      throw new Error('Network failure while connecting to SonarCloud API: timeout');
    }
  };
  const { runner, logger } = createWatchHarness(dir, {
    durationMs: 10,
    intervalMs: 10,
    clock,
    orchestrator,
    retryDelaysMs: [25, 25, 25]
  });
  const session = await runner.run();
  assert.strictEqual(attempts, 1);
  assert.strictEqual(session.successfulCycles, 0);
  assert.notStrictEqual(session.cycles[0].status, 'succeeded');
  await logger.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('Missing configuration on restart preserves the previous session record', async () => {
  const dir = makeDir('config-preserve');
  const previous = {
    startedAt: '2026-12-23T00:00:00.000Z',
    plannedEndAt: '2026-12-23T06:00:00.000Z',
    endedAt: '2026-12-23T01:00:00.000Z',
    durationMs: 21600000,
    intervalMs: 900000,
    cycleCount: 4,
    successfulCycles: 3,
    failedCycles: 1,
    consecutiveFailures: 0,
    lastCycleStatus: 'succeeded',
    status: 'interrupted',
    pid: 42,
    workflowRunIds: ['run-a', 'run-b'],
    cycles: [{ cycle: 1, status: 'succeeded', workflowRunId: 'run-a' }],
    liveFixingAuthorized: false
  };
  fs.writeFileSync(path.join(dir, 'watch-session.json'), `${JSON.stringify(previous, null, 2)}\n`);
  const harness = createWatchHarness(dir, {
    config: { TARGET_REPO: 'swapnachoudhary43/night-shift-ledger' },
    durationMs: 40,
    intervalMs: 15
  });
  await assert.rejects(() => harness.runner.run(), /SONAR_TOKEN|SONAR_PROJECT_KEY|Invalid configuration/);
  const saved = readWatchSession(path.join(dir, 'watch-session.json'));
  assert.deepStrictEqual(saved.workflowRunIds, ['run-a', 'run-b']);
  assert.strictEqual(saved.cycleCount, 4);
  assert.strictEqual(saved.startedAt, previous.startedAt);
  assert.strictEqual(saved.plannedEndAt, previous.plannedEndAt);
  assert.strictEqual(saved.cycles[0].workflowRunId, 'run-a');
  await harness.logger.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('A finished Omega workflow is recovered without a second Scout fetch', async () => {
  const dir = makeDir('omega-recover');
  const fetchCalls = [];
  const harness = createWatchHarness(dir, {
    durationMs: 10,
    intervalMs: 10,
    fetchCalls
  });
  await harness.orchestrator.run({ resume: false });
  const savedOmega = readSavedOmegaCheckpoint(path.join(dir, 'omega-workflow-checkpoint.json'));
  assert.strictEqual(savedOmega.checkpoint.phase, 'finished');
  const scoutBefore = scoutFetchCount(fetchCalls);

  fs.writeFileSync(path.join(dir, 'watch-session.json'), `${JSON.stringify({
    startedAt: new Date(harness.clock.now()).toISOString(),
    plannedEndAt: new Date(harness.clock.now() + 10).toISOString(),
    endedAt: null,
    durationMs: 10,
    intervalMs: 10,
    cycleCount: 1,
    successfulCycles: 0,
    failedCycles: 0,
    consecutiveFailures: 0,
    lastCycleStartedAt: new Date(harness.clock.now()).toISOString(),
    lastCycleEndedAt: null,
    lastCycleStatus: 'running',
    status: 'running',
    pid: process.pid,
    workflowRunIds: [],
    cycles: [],
    liveFixingAuthorized: false
  }, null, 2)}\n`);

  let omegaRuns = 0;
  const originalRun = harness.orchestrator.run.bind(harness.orchestrator);
  harness.orchestrator.run = async (...args) => {
    omegaRuns += 1;
    return originalRun(...args);
  };

  const session = await harness.runner.run();
  assert.strictEqual(omegaRuns, 0);
  assert.strictEqual(session.cycleCount, 1);
  assert.strictEqual(session.successfulCycles, 1);
  assert.strictEqual(session.cycles[0].workflowRunId, savedOmega.workflowRunId);
  assert.strictEqual(session.cycles[0].recovered, true);
  assert.strictEqual(scoutFetchCount(fetchCalls), scoutBefore);
  await harness.logger.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('A newly opened cycle does not reuse the previous finished Omega workflow', async () => {
  const dir = makeDir('omega-next-cycle');
  const fetchCalls = [];
  const harness = createWatchHarness(dir, {
    durationMs: 10,
    intervalMs: 10,
    fetchCalls
  });
  await harness.orchestrator.run({ resume: false });
  const savedOmega = readSavedOmegaCheckpoint(path.join(dir, 'omega-workflow-checkpoint.json'));
  assert.strictEqual(savedOmega.checkpoint.phase, 'finished');
  const previousRunId = savedOmega.workflowRunId;
  const scoutBefore = scoutFetchCount(fetchCalls);

  fs.writeFileSync(path.join(dir, 'watch-session.json'), `${JSON.stringify({
    startedAt: new Date(harness.clock.now()).toISOString(),
    plannedEndAt: new Date(harness.clock.now() + 10).toISOString(),
    endedAt: null,
    durationMs: 10,
    intervalMs: 10,
    cycleCount: 2,
    successfulCycles: 1,
    failedCycles: 0,
    consecutiveFailures: 0,
    lastCycleStartedAt: new Date(harness.clock.now()).toISOString(),
    lastCycleEndedAt: null,
    lastCycleStatus: 'running',
    status: 'running',
    pid: process.pid,
    workflowRunIds: [previousRunId],
    openCyclePreviousWorkflowRunId: previousRunId,
    cycles: [{ cycle: 1, status: 'succeeded', workflowRunId: previousRunId }],
    liveFixingAuthorized: false
  }, null, 2)}\n`);

  let omegaRuns = 0;
  const originalRun = harness.orchestrator.run.bind(harness.orchestrator);
  harness.orchestrator.run = async (...args) => {
    omegaRuns += 1;
    return originalRun(...args);
  };

  const session = await harness.runner.run();
  assert.ok(omegaRuns >= 1);
  assert.strictEqual(session.cycleCount, 2);
  assert.strictEqual(session.cycles[1].recovered, false);
  assert.notStrictEqual(session.cycles[1].workflowRunId, previousRunId);
  assert.ok(scoutFetchCount(fetchCalls) > scoutBefore);
  await harness.logger.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('Watch reports distinguish Omega success from verification and Quality Gate results', async () => {
  const dir = makeDir('report-gates');
  const orchestrator = {
    liveFixingAuthorized: false,
    fixer: { liveFixingAuthorized: false },
    checkpointPath: path.join(dir, 'omega-workflow-checkpoint.json'),
    async run() {
      return {
        status: 'succeeded',
        workflowRunId: 'gate-run',
        resumed: false,
        output: {
          report: {
            scout: { total: 1, added: 1, updated: 0 },
            qualityGate: {
              submission: 'UNAVAILABLE',
              submissionPassed: false,
              target: 'ERROR'
            },
            sonar: {
              submission: { available: false, passed: false, gateStatus: 'UNAVAILABLE' },
              target: { available: true, passed: false, gateStatus: 'ERROR' }
            }
          },
          verification: {
            submissionGate: { available: false, passed: false, gateStatus: 'UNAVAILABLE' },
            targetGate: { available: true, passed: false, gateStatus: 'ERROR' }
          }
        }
      };
    }
  };
  const { runner, logger } = createWatchHarness(dir, {
    durationMs: 10,
    intervalMs: 10,
    orchestrator
  });
  const session = await runner.run();
  assert.strictEqual(session.cycles[0].status, 'succeeded');
  assert.strictEqual(session.cycles[0].omegaStatus, 'succeeded');
  assert.strictEqual(session.cycles[0].verificationAvailable, false);
  assert.strictEqual(session.cycles[0].submissionPassed, false);
  assert.strictEqual(session.cycles[0].targetPassed, false);
  assert.strictEqual(session.cycles[0].targetGate, 'ERROR');
  const json = JSON.parse(fs.readFileSync(runner.lastReportPaths.jsonPath, 'utf8'));
  const text = fs.readFileSync(runner.lastReportPaths.textPath, 'utf8');
  assert.strictEqual(json.cycles[0].submissionPassed, false);
  assert.strictEqual(json.lastQualityGate.verificationAvailable, false);
  assert.match(text, /Submission quality gate passed: false/);
  assert.match(text, /Verification available: false/);
  assert.match(text, /All cycles succeeded: true/);
  await logger.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('Verify-time authentication failure stops the watch session', async () => {
  const dir = makeDir('verify-auth');
  const fetchImpl = async (url) => {
    const parsed = new URL(url);
    if (parsed.pathname.endsWith('/issues/search') && !parsed.searchParams.get('issues')) {
      return createSonarMockFetch({ issues: [EVAL_ISSUE], gateStatus: 'NONE' })(url);
    }
    return {
      ok: false,
      status: 401,
      statusText: 'Unauthorized',
      text: async () => 'Insufficient privileges',
      json: async () => ({ errors: [{ msg: 'Unauthorized' }] })
    };
  };
  const { runner, logger } = createWatchHarness(dir, {
    durationMs: 40,
    intervalMs: 15,
    fetchImpl,
    config: baseConfig({ SONAR_SUBMISSION_PROJECT_KEY: 'swapnachoudhary43_night-shift' })
  });
  await assert.rejects(() => runner.run(), /authentication failed|HTTP 401|AUTH/);
  const session = readWatchSession(path.join(dir, 'watch-session.json'));
  assert.strictEqual(session.status, 'failed');
  assert.strictEqual(session.successfulCycles, 0);
  await logger.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('WatchRunner rejects traversal and absolute lock paths outside the project', () => {
  const outsideName = `night-shift-outside-${Date.now()}.lock`;
  const relativeOutside = path.join('..', outsideName);
  const windowsOutside = `..\\${outsideName}`;
  const absoluteOutside = path.join(os.tmpdir(), outsideName);

  for (const lockPath of ['../outside.lock', '..\\outside.lock', relativeOutside, windowsOutside, absoluteOutside]) {
    assert.throws(
      () => new WatchRunner({
        config: baseConfig(),
        lockPath,
        sessionPath: path.join('state', `reject-${Date.now()}.json`),
        reportDir: 'runs',
        handleSignals: false
      }),
      /path traversal|unexpected absolute path|Invalid watch lock path/
    );
  }

  for (const candidate of [
    path.resolve('outside.lock'),
    path.resolve('..', 'outside.lock'),
    path.resolve('..', outsideName),
    absoluteOutside
  ]) {
    assert.strictEqual(fs.existsSync(candidate), false);
  }
});

test('Default watch lock path still uses exclusive wx creation', () => {
  const defaultLock = path.resolve(DEFAULT_WATCH_LOCK_PATH);
  const preexisting = fs.existsSync(defaultLock);
  assert.strictEqual(preexisting, false);

  const first = new WatchRunner({
    config: baseConfig(),
    handleSignals: false,
    allowShortInterval: true,
    durationMs: 10,
    intervalMs: 10
  });
  const second = new WatchRunner({
    config: baseConfig(),
    handleSignals: false,
    allowShortInterval: true,
    durationMs: 10,
    intervalMs: 10
  });

  try {
    first.acquireLock();
    assert.ok(fs.existsSync(defaultLock));
    const payload = JSON.parse(fs.readFileSync(defaultLock, 'utf8'));
    assert.strictEqual(payload.pid, process.pid);
    assert.match(payload.ownerToken, new RegExp(`^${process.pid}\\.\\d+\\.[0-9a-f-]{36}$`, 'i'));
    assert.throws(() => second.acquireLock(), /already running|occupied|EEXIST/);
    assert.strictEqual(JSON.parse(fs.readFileSync(defaultLock, 'utf8')).ownerToken, payload.ownerToken);
  } finally {
    first.releaseLock();
    second.releaseLock();
    if (fs.existsSync(defaultLock) && !preexisting) {
      fs.unlinkSync(defaultLock);
    }
  }
});

test('Owner-token release deletes only a lock owned by this process', () => {
  const dir = makeDir('owner-token');
  const lockPath = path.join(dir, 'watch-session.lock');
  const runner = new WatchRunner({
    config: baseConfig(),
    lockPath,
    sessionPath: path.join(dir, 'watch-session.json'),
    reportDir: path.join(dir, 'reports'),
    handleSignals: false,
    allowShortInterval: true,
    durationMs: 10,
    intervalMs: 10
  });

  runner.acquireLock();
  const owned = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
  assert.strictEqual(owned.ownerToken, runner.lockOwnerToken);

  fs.writeFileSync(lockPath, `${JSON.stringify({ ...owned, ownerToken: 'foreign-owner' }, null, 2)}\n`);
  runner.releaseLock();
  assert.ok(fs.existsSync(lockPath));

  fs.writeFileSync(lockPath, `${JSON.stringify(owned, null, 2)}\n`);
  runner.lockHeld = true;
  runner.lockOwnerToken = owned.ownerToken;
  runner.releaseLock();
  assert.ok(!fs.existsSync(lockPath));
  fs.rmSync(dir, { recursive: true, force: true });
});

test('Lock release refuses missing or mismatched owner tokens', () => {
  const missingDir = makeDir('owner-token-missing');
  const missingLock = path.join(missingDir, 'watch-session.lock');
  const missingRunner = new WatchRunner({
    config: baseConfig(),
    lockPath: missingLock,
    sessionPath: path.join(missingDir, 'watch-session.json'),
    reportDir: path.join(missingDir, 'reports'),
    handleSignals: false,
    allowShortInterval: true,
    durationMs: 10,
    intervalMs: 10
  });
  missingRunner.acquireLock();
  const missingOwned = JSON.parse(fs.readFileSync(missingLock, 'utf8'));
  missingRunner.lockOwnerToken = null;
  missingRunner.releaseLock();
  assert.ok(fs.existsSync(missingLock));
  assert.strictEqual(JSON.parse(fs.readFileSync(missingLock, 'utf8')).ownerToken, missingOwned.ownerToken);

  fs.writeFileSync(missingLock, `${JSON.stringify({ pid: process.pid, createdAt: missingOwned.createdAt }, null, 2)}\n`);
  missingRunner.lockHeld = true;
  missingRunner.lockOwnerToken = missingOwned.ownerToken;
  missingRunner.releaseLock();
  assert.ok(fs.existsSync(missingLock));
  fs.rmSync(missingDir, { recursive: true, force: true });

  const mismatchDir = makeDir('owner-token-mismatch');
  const mismatchLock = path.join(mismatchDir, 'watch-session.lock');
  const mismatchRunner = new WatchRunner({
    config: baseConfig(),
    lockPath: mismatchLock,
    sessionPath: path.join(mismatchDir, 'watch-session.json'),
    reportDir: path.join(mismatchDir, 'reports'),
    handleSignals: false,
    allowShortInterval: true,
    durationMs: 10,
    intervalMs: 10
  });
  mismatchRunner.acquireLock();
  const mismatchOwned = JSON.parse(fs.readFileSync(mismatchLock, 'utf8'));
  mismatchRunner.lockOwnerToken = 'different-owner-token';
  mismatchRunner.releaseLock();
  assert.ok(fs.existsSync(mismatchLock));
  assert.strictEqual(JSON.parse(fs.readFileSync(mismatchLock, 'utf8')).ownerToken, mismatchOwned.ownerToken);
  fs.rmSync(mismatchDir, { recursive: true, force: true });
});

test('Watch lock child rejects traversal and unexpected argv paths', () => {
  const dir = makeDir('lock-child-reject');
  const childScript = fileURLToPath(new URL('./watch-lock-child.js', import.meta.url));
  const validLock = path.join(dir, 'watch-session.lock');
  const validResult = path.join(dir, 'result-a.txt');
  const outsideName = `night-shift-child-outside-${Date.now()}.txt`;
  const absoluteOutside = path.join(os.tmpdir(), outsideName);

  const cases = [
    ['../outside.lock', validResult],
    ['..\\outside.lock', validResult],
    [validLock, '../outside.txt'],
    [validLock, '..\\outside.txt'],
    [absoluteOutside, validResult],
    [validLock, absoluteOutside],
    [path.join(dir, 'other.lock'), validResult],
    [validLock, path.join(dir, 'notes.txt')]
  ];

  for (const [lockArg, resultArg] of cases) {
    const ran = spawnSync(process.execPath, [childScript, lockArg, resultArg], { encoding: 'utf8' });
    assert.notStrictEqual(ran.status, 0);
  }

  assert.strictEqual(fs.existsSync(path.resolve('outside.lock')), false);
  assert.strictEqual(fs.existsSync(path.resolve('outside.txt')), false);
  assert.strictEqual(fs.existsSync(path.resolve('..', 'outside.lock')), false);
  assert.strictEqual(fs.existsSync(path.resolve('..', 'outside.txt')), false);
  assert.strictEqual(fs.existsSync(absoluteOutside), false);
  assert.strictEqual(fs.existsSync(validResult), false);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('Watch session atomic write uses a unique temporary file and succeeds', () => {
  const dir = makeDir('atomic-write');
  const sessionPath = path.join(dir, 'watch-session.json');
  const runner = new WatchRunner({
    config: baseConfig(),
    lockPath: path.join(dir, 'watch-session.lock'),
    sessionPath,
    reportDir: path.join(dir, 'reports'),
    handleSignals: false,
    allowShortInterval: true,
    durationMs: 10,
    intervalMs: 10
  });

  const tempWrites = [];
  const originalWrite = fs.writeFileSync;
  fs.writeFileSync = function patchedWrite(file, ...args) {
    const target = String(file);
    if (target.endsWith('.tmp')) {
      tempWrites.push(target);
    }
    return originalWrite.call(this, file, ...args);
  };

  try {
    runner.session = { status: 'running', cycleCount: 1 };
    runner.persistSession();
    runner.session = { status: 'running', cycleCount: 2 };
    runner.persistSession();
  } finally {
    fs.writeFileSync = originalWrite;
  }

  assert.strictEqual(tempWrites.length, 2);
  assert.notStrictEqual(tempWrites[0], tempWrites[1]);
  for (const tempPath of tempWrites) {
    assert.match(path.basename(tempPath), /watch-session\.json\.\d+\.[0-9a-f-]{36}\.tmp$/i);
    assert.strictEqual(fs.existsSync(tempPath), false);
  }

  const saved = JSON.parse(fs.readFileSync(sessionPath, 'utf8'));
  assert.strictEqual(saved.cycleCount, 2);
  assert.deepStrictEqual(fs.readdirSync(dir).filter((name) => name.endsWith('.tmp')), []);
  fs.rmSync(dir, { recursive: true, force: true });
});
