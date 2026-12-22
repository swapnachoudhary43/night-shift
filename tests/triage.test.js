import test from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { TriageAgent } from '../src/triage.js';
import { CheckpointManager } from '../src/checkpoint.js';
import { Logger } from '../src/logger.js';

test('TriageAgent classifies critical and blocker issues as needs-human', () => {
  const triage = new TriageAgent();

  const criticalIssue = { key: 'ISSUE-1', severity: 'CRITICAL', type: 'BUG', message: 'Null pointer exception in parser' };
  const blockerIssue = { key: 'ISSUE-2', severity: 'BLOCKER', type: 'VULNERABILITY', message: 'SQL injection risk' };

  const res1 = triage.classifyIssue(criticalIssue);
  assert.strictEqual(res1.status, 'needs-human');
  assert.ok(res1.reason.includes('CRITICAL'));

  const res2 = triage.classifyIssue(blockerIssue);
  assert.strictEqual(res2.status, 'needs-human');
  assert.ok(res2.reason.includes('Vulnerability') || res2.reason.includes('security') || res2.reason.includes('BLOCKER'));
});

test('TriageAgent classifies security vulnerabilities and security-related issues as needs-human', () => {
  const triage = new TriageAgent();

  const vulnIssue = { key: 'ISSUE-3', severity: 'MAJOR', type: 'VULNERABILITY', message: 'Unsafe deserialization' };
  const securityHotspot = { key: 'ISSUE-4', severity: 'MINOR', type: 'SECURITY_HOTSPOT', message: 'Check CORS policy' };
  const secKeywordIssue = { key: 'ISSUE-5', severity: 'MINOR', type: 'BUG', message: 'Potential security flaw in header' };

  assert.strictEqual(triage.classifyIssue(vulnIssue).status, 'needs-human');
  assert.strictEqual(triage.classifyIssue(securityHotspot).status, 'needs-human');
  assert.strictEqual(triage.classifyIssue(secKeywordIssue).status, 'needs-human');
});

test('TriageAgent classifies eval, dynamic code execution, authentication, and secret issues as needs-human', () => {
  const triage = new TriageAgent();

  const evalIssue = { key: 'ISSUE-6', severity: 'MAJOR', type: 'CODE_SMELL', message: 'Avoid using eval() for dynamic execution' };
  const authIssue = { key: 'ISSUE-7', severity: 'MAJOR', type: 'CODE_SMELL', message: 'Weak authentication token handling' };
  const secretIssue = { key: 'ISSUE-8', severity: 'MAJOR', type: 'CODE_SMELL', message: 'Hardcoded api secret key' };

  assert.strictEqual(triage.classifyIssue(evalIssue).status, 'needs-human');
  assert.strictEqual(triage.classifyIssue(authIssue).status, 'needs-human');
  assert.strictEqual(triage.classifyIssue(secretIssue).status, 'needs-human');
});

test('TriageAgent classifies safe maintainability issues as safe', () => {
  const triage = new TriageAgent();

  const safeSmell = { key: 'ISSUE-9', severity: 'MINOR', type: 'CODE_SMELL', component: 'src/notes.js', message: 'Unused local variable x' };
  const safeBug = { key: 'ISSUE-10', severity: 'INFO', type: 'BUG', component: 'src/notes.js', message: 'Missing documentation' };

  const res1 = triage.classifyIssue(safeSmell);
  assert.strictEqual(res1.status, 'safe');

  const res2 = triage.classifyIssue(safeBug);
  assert.strictEqual(res2.status, 'safe');
});

test('TriageAgent classifies MAJOR issues as needs-human', () => {
  const triage = new TriageAgent();
  const majorIssue = { key: 'ISSUE-MAJOR', severity: 'MAJOR', type: 'CODE_SMELL', component: 'src/report.js', message: 'Complex function' };
  const res = triage.classifyIssue(majorIssue);
  assert.strictEqual(res.status, 'needs-human');
});

test('TriageAgent classifies MEDIUM, WARNING, and LOW issues as needs-human', () => {
  const triage = new TriageAgent();
  for (const severity of ['MEDIUM', 'WARNING', 'LOW']) {
    const res = triage.classifyIssue({
      key: `ISSUE-${severity}`,
      severity,
      type: 'CODE_SMELL',
      component: 'src/report.js',
      message: 'Unused local variable x'
    });
    assert.strictEqual(res.status, 'needs-human');
  }
});

test('TriageAgent classifies the real ledger eval Sonar issue as needs-human', () => {
  const triage = new TriageAgent();
  const realEvalIssue = {
    key: 'AaKfdiBFyhlVb78TS2Su',
    rule: 'javascript:S1523',
    severity: 'CRITICAL',
    component: 'swapnachoudhary43_night-shift-ledger:src/report.js',
    message: 'Make sure that this dynamic injection or execution of code is safe.',
    type: 'VULNERABILITY'
  };
  const res = triage.classifyIssue(realEvalIssue);
  assert.strictEqual(res.status, 'needs-human');
});

test('TriageAgent classifies MINOR eval issues as needs-human', () => {
  const triage = new TriageAgent();
  const res = triage.classifyIssue({
    key: 'ISSUE-EVAL-MINOR',
    rule: 'javascript:S1523',
    severity: 'MINOR',
    type: 'CODE_SMELL',
    component: 'src/report.js',
    message: 'Make sure that this dynamic injection or execution of code is safe.'
  });
  assert.strictEqual(res.status, 'needs-human');
});

test('TriageAgent classifies sensitive component paths as needs-human', () => {
  const triage = new TriageAgent();
  const sensitivePathIssue = { key: 'ISSUE-PATH', severity: 'MINOR', type: 'CODE_SMELL', component: 'src/auth/login.js', message: 'Minor style fix' };
  const res = triage.classifyIssue(sensitivePathIssue);
  assert.strictEqual(res.status, 'needs-human');
});

test('TriageAgent classifies Sonar issue with message "dynamic injection or execution of code is safe" as needs-human', () => {
  const triage = new TriageAgent();
  const sonarInjectionIssue = { key: 'ISSUE-INJ', severity: 'MINOR', type: 'CODE_SMELL', message: 'dynamic injection or execution of code is safe' };
  const res = triage.classifyIssue(sonarInjectionIssue);
  assert.strictEqual(res.status, 'needs-human');
});

test('TriageAgent classifies uncertain cases as needs-human', () => {
  const triage = new TriageAgent();

  const uncertainIssue = { key: 'ISSUE-11', severity: 'UNKNOWN', type: 'UNKNOWN_TYPE', message: 'Strange custom inspection' };

  const res = triage.classifyIssue(uncertainIssue);
  assert.strictEqual(res.status, 'needs-human');
  assert.ok(res.reason.includes('Uncertain'));
});

test('TriageAgent triages queue and integrates with CheckpointManager preserving metadata and completed steps', async () => {
  const testStateDir = path.join('state', 'test-triage-' + Date.now());
  const checkpointMgr = new CheckpointManager({ stateDir: testStateDir });
  const testLogger = new Logger({ logDir: path.join('runs', 'test-triage-log-' + Date.now()), consoleEnabled: false });

  // Save existing checkpoint with completed step
  await checkpointMgr.saveCheckpoint('ISSUE-SAFE-1', {
    key: 'ISSUE-SAFE-1',
    rule: 'js:S100',
    severity: 'MINOR',
    type: 'CODE_SMELL',
    message: 'Unused import',
    component: 'src/notes.js',
    triageStatus: 'pending',
    completedWorkflowStep: 'analysis_done'
  });

  await checkpointMgr.saveCheckpoint('ISSUE-CRIT-1', {
    key: 'ISSUE-CRIT-1',
    rule: 'js:S200',
    severity: 'CRITICAL',
    type: 'BUG',
    message: 'Critical system crash risk',
    triageStatus: 'pending'
  });

  const triageAgent = new TriageAgent({
    checkpointMgr,
    logger: testLogger
  });

  const stats = await triageAgent.triageQueue();
  assert.strictEqual(stats.processed, 2);
  assert.strictEqual(stats.safe, 1);
  assert.strictEqual(stats.needsHuman, 1);

  // Verify checkpoint updates and preservation
  const cpSafe = checkpointMgr.loadCheckpoint('ISSUE-SAFE-1');
  assert.strictEqual(cpSafe.triageStatus, 'safe');
  assert.strictEqual(cpSafe.completedWorkflowStep, 'analysis_done');
  assert.ok(cpSafe.triageReason);
  assert.ok(cpSafe.triagedAt);

  const cpCrit = checkpointMgr.loadCheckpoint('ISSUE-CRIT-1');
  assert.strictEqual(cpCrit.triageStatus, 'needs-human');
  assert.ok(cpCrit.triageReason);

  // Test idempotency / checkpoint safety: already triaged or completed checkpoints are not reprocessed or overwritten
  await checkpointMgr.saveCheckpoint('ISSUE-COMPLETED-1', {
    key: 'ISSUE-COMPLETED-1',
    severity: 'MINOR',
    type: 'CODE_SMELL',
    message: 'Test message',
    triageStatus: 'safe',
    completedWorkflowStep: 'fix_applied'
  });

  const stats2 = await triageAgent.triageQueue([
    {
      key: 'ISSUE-COMPLETED-1',
      severity: 'MINOR',
      type: 'CODE_SMELL',
      message: 'Test message modified'
    }
  ]);
  assert.strictEqual(stats2.processed, 0); // Should be skipped

  const cpCompleted = checkpointMgr.loadCheckpoint('ISSUE-COMPLETED-1');
  assert.strictEqual(cpCompleted.triageStatus, 'safe'); // Preserved, not overwritten

  // Cleanup
  await testLogger.close();
  fs.rmSync(testStateDir, { recursive: true, force: true });
  fs.rmSync(testLogger.logFilePath, { force: true });
  try { fs.rmdirSync(path.dirname(testLogger.logFilePath)); } catch {}
});
