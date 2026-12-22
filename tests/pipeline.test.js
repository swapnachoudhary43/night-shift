import test from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { ScoutTriagePipeline } from '../src/pipeline.js';
import { CheckpointManager } from '../src/checkpoint.js';
import { Logger } from '../src/logger.js';

function createMockFetch(issues) {
  return async () => ({
    ok: true,
    status: 200,
    json: async () => ({
      total: issues.length,
      issues
    })
  });
}

test('Scout -> Triage pipeline checkpoints each stage and classifies the real eval issue as needs-human', async () => {
  const stamp = Date.now();
  const testStateDir = path.join('state', `test-pipeline-${stamp}`);
  const testLogDir = path.join('runs', `test-pipeline-log-${stamp}`);
  const checkpointMgr = new CheckpointManager({ stateDir: testStateDir });
  const logger = new Logger({ logDir: testLogDir, consoleEnabled: false });

  const issues = [
    {
      key: 'AaKfdiBFyhlVb78TS2Su',
      rule: 'javascript:S1523',
      severity: 'CRITICAL',
      component: 'swapnachoudhary43_night-shift-ledger:src/report.js',
      message: 'Make sure that this dynamic injection or execution of code is safe.',
      type: 'VULNERABILITY',
      status: 'OPEN'
    },
    {
      key: 'ISSUE-SAFE-PIPE',
      rule: 'javascript:S1481',
      severity: 'MINOR',
      component: 'swapnachoudhary43_night-shift-ledger:src/notes.js',
      message: 'Unused local variable x',
      type: 'CODE_SMELL',
      status: 'OPEN'
    }
  ];

  const pipeline = new ScoutTriagePipeline({
    config: {
      TARGET_REPO: 'swapnachoudhary43/night-shift-ledger',
      SONAR_TOKEN: 'test-token',
      SONAR_PROJECT_KEY: 'swapnachoudhary43_night-shift-ledger'
    },
    logger,
    checkpointMgr,
    fetchImpl: createMockFetch(issues)
  });

  const summary = await pipeline.run();
  assert.strictEqual(summary.scout.added, 2);
  assert.strictEqual(summary.triage.processed, 2);
  assert.strictEqual(summary.triage.safe, 1);
  assert.strictEqual(summary.triage.needsHuman, 1);

  const evalCheckpoint = checkpointMgr.loadCheckpoint('AaKfdiBFyhlVb78TS2Su');
  assert.strictEqual(evalCheckpoint.triageStatus, 'needs-human');
  assert.ok(evalCheckpoint.triagedAt);

  const safeCheckpoint = checkpointMgr.loadCheckpoint('ISSUE-SAFE-PIPE');
  assert.strictEqual(safeCheckpoint.triageStatus, 'safe');

  const pipelineCheckpoint = checkpointMgr.loadCheckpoint('PIPELINE');
  assert.strictEqual(pipelineCheckpoint.lastCompletedStage, 'triage');
  assert.strictEqual(pipelineCheckpoint.completedWorkflowStep, 'triage');
  assert.strictEqual(pipelineCheckpoint.triageNeedsHuman, 1);

  const second = await pipeline.run();
  assert.strictEqual(second.scout.added, 0);
  assert.strictEqual(second.scout.updated, 2);
  assert.strictEqual(second.triage.processed, 0);
  assert.strictEqual(second.triage.skipped, 2);

  const evalAfterResume = checkpointMgr.loadCheckpoint('AaKfdiBFyhlVb78TS2Su');
  assert.strictEqual(evalAfterResume.triageStatus, 'needs-human');
  assert.strictEqual(evalAfterResume.triagedAt, evalCheckpoint.triagedAt);

  await logger.close();
  fs.rmSync(testStateDir, { recursive: true, force: true });
  fs.rmSync(testLogDir, { recursive: true, force: true });
});

test('Scout -> Triage pipeline resumes triage without reclassifying completed issues', async () => {
  const stamp = Date.now();
  const testStateDir = path.join('state', `test-pipeline-resume-${stamp}`);
  const checkpointMgr = new CheckpointManager({ stateDir: testStateDir });

  await checkpointMgr.saveCheckpoint('ISSUE-DONE', {
    key: 'ISSUE-DONE',
    rule: 'javascript:S1481',
    severity: 'MINOR',
    component: 'src/notes.js',
    message: 'Unused local variable x',
    type: 'CODE_SMELL',
    triageStatus: 'safe',
    triageReason: 'already classified',
    triagedAt: '2026-12-22T00:00:00.000Z',
    completedWorkflowStep: 'triaged'
  });

  const pipeline = new ScoutTriagePipeline({
    config: {
      TARGET_REPO: 'org/repo',
      SONAR_TOKEN: 'test-token',
      SONAR_PROJECT_KEY: 'proj'
    },
    checkpointMgr,
    fetchImpl: createMockFetch([
      {
        key: 'ISSUE-DONE',
        rule: 'javascript:S1481',
        severity: 'MINOR',
        component: 'src/notes.js',
        message: 'Unused local variable x',
        type: 'CODE_SMELL',
        status: 'OPEN'
      },
      {
        key: 'ISSUE-NEW',
        rule: 'javascript:S1135',
        severity: 'INFO',
        component: 'src/notes.js',
        message: 'Complete the task associated to this TODO comment',
        type: 'CODE_SMELL',
        status: 'OPEN'
      }
    ])
  });

  const summary = await pipeline.run();
  assert.strictEqual(summary.triage.processed, 1);
  assert.strictEqual(summary.triage.skipped, 1);

  const done = checkpointMgr.loadCheckpoint('ISSUE-DONE');
  assert.strictEqual(done.triageStatus, 'safe');
  assert.strictEqual(done.triagedAt, '2026-12-22T00:00:00.000Z');
  assert.strictEqual(done.triageReason, 'already classified');

  const added = checkpointMgr.loadCheckpoint('ISSUE-NEW');
  assert.strictEqual(added.triageStatus, 'safe');

  fs.rmSync(testStateDir, { recursive: true, force: true });
});
