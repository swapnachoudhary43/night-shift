import test from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { OmegaOrchestrator, readSavedOmegaCheckpoint, selectFixerCandidates } from '../src/omega-orchestrator.js';
import { CheckpointManager } from '../src/checkpoint.js';
import { TriageAgent } from '../src/triage.js';
import { Logger } from '../src/logger.js';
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
  key: 'ISSUE-SAFE-OMEGA',
  rule: 'javascript:S1481',
  severity: 'MINOR',
  component: 'swapnachoudhary43_night-shift-ledger:src/notes.js',
  message: 'Unused local variable x',
  type: 'CODE_SMELL',
  status: 'OPEN'
};

function createMockFetch(issues) {
  return createSonarMockFetch({ issues, gateStatus: 'NONE' });
}

function readCalls(callLogPath) {
  if (!fs.existsSync(callLogPath)) {
    return [];
  }
  return fs.readFileSync(callLogPath, 'utf8')
    .trim()
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => JSON.parse(line).name);
}

function createTestOrchestrator(dir, issues, extra = {}) {
  const checkpointMgr = extra.checkpointMgr || new CheckpointManager({ stateDir: dir });
  const logger = extra.logger || new Logger({ logDir: path.join(dir, 'logs'), consoleEnabled: false });
  const orchestrator = new OmegaOrchestrator({
    config: {
      TARGET_REPO: 'swapnachoudhary43/night-shift-ledger',
      SONAR_TOKEN: 'test-token',
      SONAR_PROJECT_KEY: 'swapnachoudhary43_night-shift-ledger'
    },
    logger,
    checkpointMgr,
    checkpointPath: path.join(dir, 'omega-workflow-checkpoint.json'),
    callLogPath: path.join(dir, 'calls.jsonl'),
    fetchImpl: createMockFetch(issues),
    reportDir: path.join(dir, 'reports'),
    ...extra
  });
  return { orchestrator, checkpointMgr, logger };
}

test('Omega workflow runs Scout, Triage, and the safety boundary without model calls', async () => {
  const dir = path.join('state', `test-omega-run-${Date.now()}`);
  fs.mkdirSync(dir, { recursive: true });
  const { orchestrator, checkpointMgr, logger } = createTestOrchestrator(dir, [EVAL_ISSUE, SAFE_ISSUE]);

  const summary = await orchestrator.run({ resume: false });
  assert.strictEqual(summary.status, 'succeeded');
  assert.strictEqual(summary.resumed, false);
  assert.ok(summary.workflowRunId);
  assert.deepStrictEqual(summary.steps.map((step) => step.nodeId), ['input', 'scout', 'triage', 'safety', 'fixer', 'verify', 'final']);

  const evalCheckpoint = checkpointMgr.loadCheckpoint(EVAL_ISSUE.key);
  assert.strictEqual(evalCheckpoint.triageStatus, 'needs-human');

  const safeCheckpoint = checkpointMgr.loadCheckpoint(SAFE_ISSUE.key);
  assert.strictEqual(safeCheckpoint.triageStatus, 'safe');

  assert.deepStrictEqual(summary.output.eligibleForFixer.map((issue) => issue.key), [SAFE_ISSUE.key]);
  assert.ok(summary.output.blockedFromFixer.some((issue) => issue.key === EVAL_ISSUE.key));
  assert.strictEqual(summary.output.fixerImplemented, true);
  assert.ok(Array.isArray(summary.output.fixes));
  assert.ok(!summary.output.fixes.some((item) => item.key === EVAL_ISSUE.key && item.invokedTirion));

  const saved = readSavedOmegaCheckpoint(path.join(dir, 'omega-workflow-checkpoint.json'));
  assert.strictEqual(saved.checkpoint.phase, 'finished');
  assert.ok(saved.workflowRunId);

  await logger.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('Omega workflow persists checkpoints after completed steps', async () => {
  const dir = path.join('state', `test-omega-ckpt-${Date.now()}`);
  fs.mkdirSync(dir, { recursive: true });
  const { orchestrator, logger } = createTestOrchestrator(dir, [EVAL_ISSUE, SAFE_ISSUE]);

  await orchestrator.run({ resume: false });

  const historyPath = path.join(dir, 'omega-workflow-checkpoint.json.jsonl');
  const history = fs.readFileSync(historyPath, 'utf8')
    .trim()
    .split(/\r?\n/)
    .map((line) => JSON.parse(line));

  assert.ok(history.some((item) => item.completedNodeIds.includes('scout') && item.nextNodeIds.includes('triage')));
  assert.ok(history.some((item) => item.completedNodeIds.includes('triage') && item.nextNodeIds.includes('safety')));
  assert.ok(history.some((item) => item.completedNodeIds.includes('safety') && item.nextNodeIds.includes('fixer')));
  assert.ok(history.some((item) => item.completedNodeIds.includes('fixer') && item.nextNodeIds.includes('verify')));
  assert.strictEqual(history.at(-1).phase, 'finished');

  const saved = readSavedOmegaCheckpoint(path.join(dir, 'omega-workflow-checkpoint.json'));
  assert.strictEqual(saved.checkpoint.phase, 'finished');
  assert.ok(saved.checkpoint.completedNodeIds.includes('scout'));
  assert.ok(saved.checkpoint.completedNodeIds.includes('triage'));
  assert.ok(saved.checkpoint.completedNodeIds.includes('safety'));
  assert.ok(saved.checkpoint.completedNodeIds.includes('fixer'));
  assert.ok(saved.checkpoint.completedNodeIds.includes('verify'));

  await logger.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('Omega safety boundary never sends needs-human or reclassified issues to a future fixer', async () => {
  const dir = path.join('state', `test-omega-safety-${Date.now()}`);
  const checkpointMgr = new CheckpointManager({ stateDir: dir });
  const triage = new TriageAgent({ checkpointMgr });

  await checkpointMgr.saveCheckpoint(EVAL_ISSUE.key, {
    ...EVAL_ISSUE,
    triageStatus: 'safe',
    triageReason: 'incorrectly marked safe'
  });
  await checkpointMgr.saveCheckpoint('ISSUE-HOTSPOT', {
    key: 'ISSUE-HOTSPOT',
    rule: 'javascript:S1313',
    severity: 'MINOR',
    type: 'SECURITY_HOTSPOT',
    component: 'src/notes.js',
    message: 'Check this hardcoded IP',
    triageStatus: 'safe'
  });
  await checkpointMgr.saveCheckpoint('ISSUE-AUTH-PATH', {
    key: 'ISSUE-AUTH-PATH',
    rule: 'javascript:S1481',
    severity: 'MINOR',
    type: 'CODE_SMELL',
    component: 'src/auth/login.js',
    message: 'Unused local variable x',
    triageStatus: 'safe'
  });
  await checkpointMgr.saveCheckpoint(SAFE_ISSUE.key, {
    ...SAFE_ISSUE,
    triageStatus: 'safe'
  });
  await checkpointMgr.saveCheckpoint('ISSUE-PENDING', {
    key: 'ISSUE-PENDING',
    severity: 'MINOR',
    type: 'CODE_SMELL',
    component: 'src/notes.js',
    message: 'Unused local variable y',
    triageStatus: 'pending'
  });

  const selection = selectFixerCandidates(checkpointMgr, triage);
  assert.deepStrictEqual(selection.eligibleForFixer.map((issue) => issue.key), [SAFE_ISSUE.key]);
  assert.ok(selection.blockedFromFixer.some((issue) => issue.key === EVAL_ISSUE.key));
  assert.ok(selection.blockedFromFixer.some((issue) => issue.key === 'ISSUE-HOTSPOT'));
  assert.ok(selection.blockedFromFixer.some((issue) => issue.key === 'ISSUE-AUTH-PATH'));
  assert.ok(selection.blockedFromFixer.some((issue) => issue.key === 'ISSUE-PENDING'));
  assert.strictEqual(selection.fixerImplemented, true);

  fs.rmSync(dir, { recursive: true, force: true });
});

test('Omega resume after a simulated interruption skips completed Scout and keeps the eval issue needs-human', async () => {
  const dir = path.join('state', `test-omega-crash-${Date.now()}`);
  fs.mkdirSync(dir, { recursive: true });
  const childScript = fileURLToPath(new URL('./omega-crash-child.js', import.meta.url));
  const child = spawn(process.execPath, [childScript, dir], { stdio: 'ignore' });
  const exited = new Promise((resolveExit) => child.once('exit', (code, signal) => resolveExit({ code, signal })));

  const started = Date.now();
  while (!readCalls(path.join(dir, 'calls.jsonl')).includes('triage_issues')) {
    if (child.exitCode !== null || Date.now() - started > 30000) {
      throw new Error('Omega crash child never reached triage');
    }
    await new Promise((resolveWait) => setTimeout(resolveWait, 25));
  }

  child.kill('SIGKILL');
  const crash = await exited;
  assert.ok(crash.signal === 'SIGKILL' || crash.code !== 0 || crash.signal);

  const saved = readSavedOmegaCheckpoint(path.join(dir, 'omega-workflow-checkpoint.json'));
  assert.ok(saved);
  assert.notStrictEqual(saved.checkpoint.phase, 'finished');
  assert.ok(saved.checkpoint.completedNodeIds.includes('scout'));
  assert.ok(saved.checkpoint.nextNodeIds.includes('triage'));
  assert.deepStrictEqual(readCalls(path.join(dir, 'calls.jsonl')).filter((name) => name === 'scout_issues'), ['scout_issues']);

  const { orchestrator, checkpointMgr, logger } = createTestOrchestrator(dir, [EVAL_ISSUE, SAFE_ISSUE]);
  const resumed = await orchestrator.run({ resume: true });
  assert.strictEqual(resumed.status, 'succeeded');
  assert.strictEqual(resumed.resumed, true);
  assert.notStrictEqual(resumed.workflowRunId, saved.workflowRunId);

  const calls = readCalls(path.join(dir, 'calls.jsonl'));
  assert.strictEqual(calls.filter((name) => name === 'scout_issues').length, 1);
  assert.ok(calls.includes('triage_issues'));
  assert.ok(calls.includes('enforce_safety_boundary'));

  const evalCheckpoint = checkpointMgr.loadCheckpoint(EVAL_ISSUE.key);
  assert.strictEqual(evalCheckpoint.triageStatus, 'needs-human');
  assert.ok(resumed.output.blockedFromFixer.some((issue) => issue.key === EVAL_ISSUE.key));
  assert.ok(!resumed.output.eligibleForFixer.some((issue) => issue.key === EVAL_ISSUE.key));

  await logger.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('A finished Omega checkpoint starts a new run and does not reclassify completed issues', async () => {
  const dir = path.join('state', `test-omega-skip-${Date.now()}`);
  fs.mkdirSync(dir, { recursive: true });
  const { orchestrator, checkpointMgr, logger } = createTestOrchestrator(dir, [EVAL_ISSUE, SAFE_ISSUE]);

  const first = await orchestrator.run({ resume: true });
  const evalFirst = checkpointMgr.loadCheckpoint(EVAL_ISSUE.key);
  const second = await orchestrator.run({ resume: true });

  assert.strictEqual(first.resumed, false);
  assert.strictEqual(second.resumed, false);
  assert.notStrictEqual(second.workflowRunId, first.workflowRunId);

  const evalSecond = checkpointMgr.loadCheckpoint(EVAL_ISSUE.key);
  assert.strictEqual(evalSecond.triageStatus, 'needs-human');
  assert.strictEqual(evalSecond.triagedAt, evalFirst.triagedAt);
  assert.ok(second.output.blockedFromFixer.some((issue) => issue.key === EVAL_ISSUE.key));

  await logger.close();
  fs.rmSync(dir, { recursive: true, force: true });
});
