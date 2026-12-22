import test from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { TirionFixer, buildTirionArgs } from '../src/tirion-fixer.js';
import { CheckpointManager } from '../src/checkpoint.js';
import { OmegaOrchestrator } from '../src/omega-orchestrator.js';
import { Logger } from '../src/logger.js';

const FIXTURE_SRC = path.join('fixtures', 'safe-smell');

const SAFE_ISSUE = {
  key: 'ISSUE-SAFE-FIX',
  rule: 'javascript:S1481',
  severity: 'MINOR',
  type: 'CODE_SMELL',
  component: 'safe-smell-fixture:src/notes.js',
  message: 'Unused local variable unusedLabel',
  triageStatus: 'safe',
  triageReason: 'low-risk smell',
  triagedAt: '2026-12-23T00:00:00.000Z'
};

const EVAL_ISSUE = {
  key: 'AaKfdiBFyhlVb78TS2Su',
  rule: 'javascript:S1523',
  severity: 'CRITICAL',
  component: 'swapnachoudhary43_night-shift-ledger:src/report.js',
  message: 'Make sure that this dynamic injection or execution of code is safe.',
  type: 'VULNERABILITY',
  triageStatus: 'needs-human'
};

function copyFixture(dest) {
  fs.mkdirSync(dest, { recursive: true });
  fs.cpSync(FIXTURE_SRC, dest, { recursive: true });
}

function createMockSpawn(handler) {
  return () => {
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.kill = () => {
      child.emit('close', 143);
    };
    queueMicrotask(() => handler(child));
    return child;
  };
}

function successJson() {
  return JSON.stringify({
    final_text: 'Removed unused variable.',
    outcome: { status: 'completed' },
    exit_classification: 'success'
  });
}

async function withWorkspace(name, fn) {
  const dir = path.join('state', `test-fixer-${name}-${Date.now()}`);
  const workspace = path.join(dir, 'workspace');
  copyFixture(workspace);
  const checkpointMgr = new CheckpointManager({ stateDir: dir });
  try {
    await fn({ dir, workspace, checkpointMgr });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('Tirion invocation uses only documented headless flags', () => {
  const args = buildTirionArgs({
    workspaceDir: 'C:/tmp/fixture',
    prompt: 'fix this',
    timeoutSeconds: 30
  });
  assert.deepStrictEqual(args, [
    '--cd', 'C:/tmp/fixture',
    '--mode', 'build',
    '--access', 'workspace',
    '--prompt-permission-mode', 'fail-on-ask',
    '--prompt', 'fix this',
    '--format', 'result-json',
    '--timeout', '30',
    '--quiet',
    '--ephemeral'
  ]);
});

test('A safe issue is eligible for the fixer', async () => {
  await withWorkspace('safe', async ({ workspace, checkpointMgr }) => {
    await checkpointMgr.saveCheckpoint(SAFE_ISSUE.key, SAFE_ISSUE);
    const fixer = new TirionFixer({
      checkpointMgr,
      workspaceDir: workspace,
      assignedWorkspace: workspace,
      liveFixingAuthorized: true,
      spawnImpl: createMockSpawn((child) => {
        fs.writeFileSync(
          path.join(workspace, 'src', 'notes.js'),
          "export function formatNote(text) {\n  return String(text || '').trim();\n}\n"
        );
        child.stdout.emit('data', successJson());
        child.emit('close', 0);
      })
    });

    const eligibility = fixer.inspectEligibility(SAFE_ISSUE);
    assert.strictEqual(eligibility.eligible, true);

    const outcome = await fixer.fixIssue(SAFE_ISSUE);
    assert.strictEqual(outcome.status, 'fixed');
    assert.strictEqual(outcome.invokedTirion, true);
    assert.strictEqual(outcome.sonarResolved, false);
    assert.strictEqual(outcome.verification.testsPassed, true);
    assert.deepStrictEqual(outcome.verification.changedFiles, ['src/notes.js']);
  });
});

test('A needs-human issue is rejected before Tirion is invoked', async () => {
  await withWorkspace('needs-human', async ({ workspace, checkpointMgr }) => {
    const issue = { ...SAFE_ISSUE, key: 'ISSUE-HUMAN', triageStatus: 'needs-human' };
    await checkpointMgr.saveCheckpoint(issue.key, issue);
    let spawned = false;
    const fixer = new TirionFixer({
      checkpointMgr,
      workspaceDir: workspace,
      assignedWorkspace: workspace,
      liveFixingAuthorized: true,
      spawnImpl: () => {
        spawned = true;
        throw new Error('Tirion should not be invoked');
      }
    });

    const outcome = await fixer.fixIssue(issue);
    assert.strictEqual(outcome.status, 'needs_human');
    assert.strictEqual(outcome.invokedTirion, false);
    assert.strictEqual(spawned, false);
  });
});

test('The real ledger eval issue is rejected and never passed to Tirion', async () => {
  await withWorkspace('eval', async ({ workspace, checkpointMgr }) => {
    await checkpointMgr.saveCheckpoint(EVAL_ISSUE.key, EVAL_ISSUE);
    let spawned = false;
    const fixer = new TirionFixer({
      checkpointMgr,
      workspaceDir: workspace,
      assignedWorkspace: workspace,
      liveFixingAuthorized: true,
      spawnImpl: () => {
        spawned = true;
        throw new Error('Tirion should not be invoked');
      }
    });

    const outcome = await fixer.fixIssue(EVAL_ISSUE);
    assert.strictEqual(outcome.status, 'needs_human');
    assert.strictEqual(spawned, false);
  });
});

test('Missing or stale triage status is rejected', async () => {
  await withWorkspace('stale', async ({ workspace, checkpointMgr }) => {
    const missing = { ...SAFE_ISSUE, key: 'ISSUE-MISSING', triageStatus: undefined };
    const pending = { ...SAFE_ISSUE, key: 'ISSUE-PENDING', triageStatus: 'pending' };
    const staleSafe = {
      ...EVAL_ISSUE,
      key: 'ISSUE-STALE',
      triageStatus: 'safe'
    };
    await checkpointMgr.saveCheckpoint(missing.key, missing);
    await checkpointMgr.saveCheckpoint(pending.key, pending);
    await checkpointMgr.saveCheckpoint(staleSafe.key, staleSafe);

    const fixer = new TirionFixer({
      checkpointMgr,
      workspaceDir: workspace,
      assignedWorkspace: workspace,
      liveFixingAuthorized: true,
      spawnImpl: () => {
        throw new Error('Tirion should not be invoked');
      }
    });

    assert.strictEqual((await fixer.fixIssue(missing)).status, 'needs_human');
    assert.strictEqual((await fixer.fixIssue(pending)).status, 'needs_human');
    assert.strictEqual((await fixer.fixIssue(staleSafe)).status, 'needs_human');
  });
});

test('Tirion timeout and non-zero exit are recorded without claiming a fix', async () => {
  await withWorkspace('timeout', async ({ workspace, checkpointMgr }) => {
    await checkpointMgr.saveCheckpoint('ISSUE-TIMEOUT', { ...SAFE_ISSUE, key: 'ISSUE-TIMEOUT' });
    const timeoutFixer = new TirionFixer({
      checkpointMgr,
      workspaceDir: workspace,
      assignedWorkspace: workspace,
      liveFixingAuthorized: true,
      timeoutMs: 20,
      spawnImpl: createMockSpawn(() => {})
    });
    const timedOut = await timeoutFixer.fixIssue({ ...SAFE_ISSUE, key: 'ISSUE-TIMEOUT' });
    assert.strictEqual(timedOut.status, 'timed_out');

    await checkpointMgr.saveCheckpoint('ISSUE-EXIT', { ...SAFE_ISSUE, key: 'ISSUE-EXIT' });
    const failFixer = new TirionFixer({
      checkpointMgr,
      workspaceDir: workspace,
      assignedWorkspace: workspace,
      liveFixingAuthorized: true,
      spawnImpl: createMockSpawn((child) => {
        child.stderr.emit('data', ' Tirion failed');
        child.emit('close', 1);
      })
    });
    const failed = await failFixer.fixIssue({ ...SAFE_ISSUE, key: 'ISSUE-EXIT' });
    assert.strictEqual(failed.status, 'failed');
    assert.strictEqual(failed.exitCode, 1);
  });
});

test('Successful Tirion exit with failed tests is not reported as fixed', async () => {
  await withWorkspace('bad-tests', async ({ workspace, checkpointMgr }) => {
    await checkpointMgr.saveCheckpoint(SAFE_ISSUE.key, SAFE_ISSUE);
    const fixer = new TirionFixer({
      checkpointMgr,
      workspaceDir: workspace,
      assignedWorkspace: workspace,
      liveFixingAuthorized: true,
      spawnImpl: createMockSpawn((child) => {
        fs.writeFileSync(
          path.join(workspace, 'src', 'notes.js'),
          "export function formatNote() {\n  throw new Error('broken');\n}\n"
        );
        child.stdout.emit('data', successJson());
        child.emit('close', 0);
      })
    });

    const outcome = await fixer.fixIssue(SAFE_ISSUE);
    assert.strictEqual(outcome.exitCode, 0);
    assert.strictEqual(outcome.status, 'failed');
    assert.strictEqual(outcome.verification.testsPassed, false);
  });
});

test('Unexpected file changes are rejected', async () => {
  await withWorkspace('broad-diff', async ({ workspace, checkpointMgr }) => {
    await checkpointMgr.saveCheckpoint(SAFE_ISSUE.key, SAFE_ISSUE);
    const fixer = new TirionFixer({
      checkpointMgr,
      workspaceDir: workspace,
      assignedWorkspace: workspace,
      liveFixingAuthorized: true,
      spawnImpl: createMockSpawn((child) => {
        fs.writeFileSync(path.join(workspace, 'src', 'notes.js'), "export function formatNote(text) {\n  return String(text || '').trim();\n}\n");
        fs.writeFileSync(path.join(workspace, 'README.md'), 'unexpected edit\n');
        child.stdout.emit('data', successJson());
        child.emit('close', 0);
      })
    });

    const outcome = await fixer.fixIssue(SAFE_ISSUE);
    assert.strictEqual(outcome.status, 'needs_human');
    assert.ok(outcome.verification.unexpectedFiles.includes('README.md'));
  });
});

test('Fixer checkpoints persist and completed outcomes are not repeated after restart', async () => {
  await withWorkspace('resume', async ({ workspace, checkpointMgr }) => {
    await checkpointMgr.saveCheckpoint(SAFE_ISSUE.key, SAFE_ISSUE);
    let invocations = 0;
    const spawnImpl = createMockSpawn((child) => {
      invocations += 1;
      fs.writeFileSync(
        path.join(workspace, 'src', 'notes.js'),
        "export function formatNote(text) {\n  return String(text || '').trim();\n}\n"
      );
      child.stdout.emit('data', successJson());
      child.emit('close', 0);
    });

    const first = new TirionFixer({
      checkpointMgr,
      workspaceDir: workspace,
      assignedWorkspace: workspace,
      liveFixingAuthorized: true,
      spawnImpl
    });
    const firstOutcome = await first.fixIssue(SAFE_ISSUE);
    assert.strictEqual(firstOutcome.status, 'fixed');

    const saved = checkpointMgr.loadCheckpoint(SAFE_ISSUE.key);
    assert.strictEqual(saved.fixerStatus, 'fixed');
    assert.ok(saved.fixerCompletedAt);

    const restarted = new TirionFixer({
      checkpointMgr,
      workspaceDir: workspace,
      assignedWorkspace: workspace,
      liveFixingAuthorized: true,
      spawnImpl
    });
    const secondOutcome = await restarted.fixIssue(saved);
    assert.strictEqual(secondOutcome.status, 'fixed');
    assert.strictEqual(secondOutcome.skipped, true);
    assert.strictEqual(invocations, 1);
  });
});

test('An interrupted in-progress fix is marked needs-human and is not retried', async () => {
  await withWorkspace('interrupted', async ({ workspace, checkpointMgr }) => {
    await checkpointMgr.saveCheckpoint(SAFE_ISSUE.key, {
      ...SAFE_ISSUE,
      fixerStatus: 'in_progress',
      fixerStartedAt: '2026-12-23T00:00:00.000Z'
    });
    let spawned = false;
    const fixer = new TirionFixer({
      checkpointMgr,
      workspaceDir: workspace,
      assignedWorkspace: workspace,
      liveFixingAuthorized: true,
      spawnImpl: () => {
        spawned = true;
        throw new Error('Tirion should not be retried');
      }
    });

    const outcome = await fixer.fixIssue(checkpointMgr.loadCheckpoint(SAFE_ISSUE.key));
    assert.strictEqual(outcome.status, 'needs_human');
    assert.strictEqual(spawned, false);
    assert.strictEqual(checkpointMgr.loadCheckpoint(SAFE_ISSUE.key).fixerStatus, 'needs_human');
  });
});

test('Omega fixer step refuses the eval issue and does not invoke Tirion without authorization', async () => {
  const dir = path.join('state', `test-omega-fixer-${Date.now()}`);
  fs.mkdirSync(dir, { recursive: true });
  const logger = new Logger({ logDir: path.join(dir, 'logs'), consoleEnabled: false });
  const checkpointMgr = new CheckpointManager({ stateDir: dir });
  let spawned = false;

  const orchestrator = new OmegaOrchestrator({
    config: {
      TARGET_REPO: 'swapnachoudhary43/night-shift-ledger',
      SONAR_TOKEN: 'test-token',
      SONAR_PROJECT_KEY: 'swapnachoudhary43_night-shift-ledger'
    },
    logger,
    checkpointMgr,
    checkpointPath: path.join(dir, 'omega-workflow-checkpoint.json'),
    liveFixingAuthorized: false,
    spawnImpl: () => {
      spawned = true;
      throw new Error('Tirion should not run');
    },
    reportDir: path.join(dir, 'reports'),
    fetchImpl: async (url) => {
      const parsed = new URL(url);
      if (parsed.pathname.endsWith('/project_analyses/search')) {
        return { ok: true, status: 200, json: async () => ({ analyses: [{ key: 'analysis-1', date: new Date().toISOString() }] }) };
      }
      if (parsed.pathname.endsWith('/qualitygates/project_status')) {
        return { ok: true, status: 200, json: async () => ({ projectStatus: { status: 'NONE', conditions: [] } }) };
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({
          total: 2,
          issues: [
            {
              key: EVAL_ISSUE.key,
              rule: EVAL_ISSUE.rule,
              severity: EVAL_ISSUE.severity,
              component: EVAL_ISSUE.component,
              message: EVAL_ISSUE.message,
              type: EVAL_ISSUE.type,
              status: 'OPEN'
            },
            {
              key: SAFE_ISSUE.key,
              rule: SAFE_ISSUE.rule,
              severity: SAFE_ISSUE.severity,
              component: 'swapnachoudhary43_night-shift-ledger:src/notes.js',
              message: SAFE_ISSUE.message,
              type: SAFE_ISSUE.type,
              status: 'OPEN'
            }
          ]
        })
      };
    }
  });

  const summary = await orchestrator.run({ resume: false });
  assert.strictEqual(summary.status, 'succeeded');
  assert.ok(summary.steps.some((step) => step.nodeId === 'fixer'));
  assert.strictEqual(spawned, false);
  assert.ok(summary.output.blockedFromFixer.some((issue) => issue.key === EVAL_ISSUE.key));
  assert.ok(!summary.output.fixes.some((issue) => issue.key === EVAL_ISSUE.key && issue.invokedTirion));
  assert.strictEqual(checkpointMgr.loadCheckpoint(EVAL_ISSUE.key).triageStatus, 'needs-human');

  await logger.close();
  fs.rmSync(dir, { recursive: true, force: true });
});
