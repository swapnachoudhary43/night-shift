import test from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { SonarCloudVerifier } from '../src/sonar-verifier.js';
import { buildRunReport, redactSecrets, renderHumanReport, writeRunReport } from '../src/run-report.js';
import { CheckpointManager } from '../src/checkpoint.js';
import { OmegaOrchestrator } from '../src/omega-orchestrator.js';
import { Logger } from '../src/logger.js';
import { createSonarMockFetch } from './sonar-mock.js';

const TARGET_KEY = 'swapnachoudhary43_night-shift-ledger';
const SUBMISSION_KEY = 'swapnachoudhary43_night-shift';
const NOW = Date.parse('2026-12-23T00:00:00.000Z');

function baseConfig(extra = {}) {
  return {
    SONAR_TOKEN: 'test-token',
    SONAR_ORGANIZATION: 'swapnachoudhary43',
    SONAR_PROJECT_KEY: TARGET_KEY,
    SONAR_SUBMISSION_PROJECT_KEY: SUBMISSION_KEY,
    SONAR_TARGET_BRANCH: 'main',
    SONAR_SUBMISSION_BRANCH: 'main',
    TARGET_REPO: 'swapnachoudhary43/night-shift-ledger',
    ...extra
  };
}

function createVerifier(fetchImpl, extra = {}) {
  return new SonarCloudVerifier({
    config: extra.config || baseConfig(),
    fetchImpl,
    now: extra.now || (() => NOW),
    maxAnalysisAgeMs: extra.maxAnalysisAgeMs
  });
}

test('Quality gate OK is recorded as passed for the requested project and analysis', async () => {
  const requested = [];
  const fetchImpl = async (url) => {
    requested.push(url);
    return createSonarMockFetch({
      analyses: [{ key: 'analysis-ok', date: '2026-12-22T20:00:00+0000', revision: 'rev-ok' }],
      gateStatus: 'OK',
      conditions: [{ metricKey: 'new_reliability_rating', status: 'OK' }]
    })(url);
  };
  const verifier = createVerifier(fetchImpl);
  const result = await verifier.verifySubmissionGate();

  assert.strictEqual(result.available, true);
  assert.strictEqual(result.passed, true);
  assert.strictEqual(result.gateStatus, 'OK');
  assert.strictEqual(result.projectKey, SUBMISSION_KEY);
  assert.strictEqual(result.branch, 'main');
  assert.strictEqual(result.analysisId, 'analysis-ok');
  assert.strictEqual(result.analysisDate, '2026-12-22T20:00:00+0000');
  assert.strictEqual(result.conditions[0].metricKey, 'new_reliability_rating');
  assert.ok(requested.some((url) => url.includes('/project_analyses/search') && url.includes(`project=${SUBMISSION_KEY}`)));
  assert.ok(requested.some((url) => url.includes('/qualitygates/project_status') && url.includes('analysisId=analysis-ok')));
});

test('Quality gate ERROR is never treated as passed even when the API returns HTTP 200', async () => {
  const verifier = createVerifier(createSonarMockFetch({
    analyses: [{ key: 'analysis-error', date: '2026-12-22T20:00:00+0000' }],
    gateStatus: 'ERROR'
  }));
  const result = await verifier.verifyTargetGate();
  assert.strictEqual(result.available, true);
  assert.strictEqual(result.passed, false);
  assert.strictEqual(result.gateStatus, 'ERROR');
});

test('No analysis available is reported as NONE and not passed', async () => {
  const verifier = createVerifier(createSonarMockFetch({ analyses: [] }));
  const result = await verifier.verifySubmissionGate();
  assert.strictEqual(result.passed, false);
  assert.strictEqual(result.gateStatus, 'NONE');
  assert.strictEqual(result.analysisId, null);
});

test('API authentication failure is unavailable and not passed', async () => {
  const verifier = createVerifier(createSonarMockFetch({ httpStatus: 401 }));
  const result = await verifier.verifySubmissionGate();
  assert.strictEqual(result.available, false);
  assert.strictEqual(result.passed, false);
  assert.strictEqual(result.gateStatus, 'UNAVAILABLE');
  assert.strictEqual(result.fatalAuth, true);
  assert.strictEqual(result.errorCode, 'AUTH');
  assert.match(result.reason, /authentication failed/i);
});

test('Network or API failure is unavailable and not passed', async () => {
  const network = createVerifier(createSonarMockFetch({ networkError: 'socket hang up' }));
  const networkResult = await network.verifyTargetGate();
  assert.strictEqual(networkResult.passed, false);
  assert.strictEqual(networkResult.gateStatus, 'UNAVAILABLE');
  assert.match(networkResult.reason, /Network failure/);
  assert.notStrictEqual(networkResult.fatalAuth, true);
  assert.notStrictEqual(networkResult.errorCode, 'AUTH');

  const api = createVerifier(createSonarMockFetch({ httpStatus: 500 }));
  const apiResult = await api.verifyTargetGate();
  assert.strictEqual(apiResult.passed, false);
  assert.strictEqual(apiResult.gateStatus, 'UNAVAILABLE');
  assert.match(apiResult.reason, /HTTP 500/);
});

test('Wrong project or branch is rejected without querying a different key', async () => {
  let called = false;
  const verifier = createVerifier(async () => {
    called = true;
    throw new Error('should not query SonarCloud');
  });

  const wrongProject = await verifier.verifyProject({
    role: 'submission',
    projectKey: TARGET_KEY,
    branch: 'main',
    expectedProjectKey: SUBMISSION_KEY,
    expectedBranch: 'main'
  });
  assert.strictEqual(wrongProject.passed, false);
  assert.strictEqual(wrongProject.gateStatus, 'UNAVAILABLE');
  assert.match(wrongProject.reason, /Wrong SonarCloud project/);

  const wrongBranch = await verifier.verifyProject({
    role: 'submission',
    projectKey: SUBMISSION_KEY,
    branch: 'develop',
    expectedProjectKey: SUBMISSION_KEY,
    expectedBranch: 'main'
  });
  assert.strictEqual(wrongBranch.passed, false);
  assert.match(wrongBranch.reason, /Wrong SonarCloud branch/);
  assert.strictEqual(called, false);

  const reused = createVerifier(createSonarMockFetch({ gateStatus: 'OK' }), {
    config: baseConfig({ SONAR_SUBMISSION_PROJECT_KEY: TARGET_KEY })
  });
  const reusedResult = await reused.verifySubmissionGate();
  assert.strictEqual(reusedResult.passed, false);
  assert.match(reusedResult.reason, /must stay separate/);
});

test('Stale analysis is detected and is not treated as a current pass', async () => {
  const verifier = createVerifier(createSonarMockFetch({
    analyses: [{ key: 'analysis-old', date: '2026-12-01T00:00:00+0000' }],
    gateStatus: 'OK'
  }));
  const result = await verifier.verifySubmissionGate();
  assert.strictEqual(result.stale, true);
  assert.strictEqual(result.passed, false);
  assert.strictEqual(result.gateStatus, 'STALE');
  assert.strictEqual(result.rawGateStatus, 'OK');
  assert.strictEqual(result.analysisId, 'analysis-old');
});

test('An individual issue still open after a green quality gate is not marked fixed', async () => {
  const verifier = createVerifier(createSonarMockFetch({
    gateStatus: 'OK',
    issues: [{ key: 'ISSUE-OPEN', status: 'OPEN', project: TARGET_KEY }],
    issueStatusByKey: { 'ISSUE-OPEN': 'OPEN' }
  }));
  const gate = await verifier.verifyTargetGate();
  assert.strictEqual(gate.passed, true);

  const result = await verifier.verifyIssue(
    { key: 'ISSUE-OPEN', triageStatus: 'safe' },
    { status: 'fixed', verification: { testsPassed: true, changedFiles: ['src/notes.js'] } }
  );
  assert.strictEqual(result.status, 'fix_attempted_unverified');
  assert.strictEqual(result.sonarResolved, false);
  assert.notStrictEqual(result.status, 'fixed_and_verified');
});

test('Fresh resolved issue data can mark a local fix as fixed_and_verified', async () => {
  const verifier = createVerifier(createSonarMockFetch({
    issues: [{ key: 'ISSUE-FIXED', status: 'RESOLVED', resolution: 'FIXED', project: TARGET_KEY }],
    issueStatusByKey: { 'ISSUE-FIXED': 'RESOLVED' }
  }));
  const result = await verifier.verifyIssue(
    { key: 'ISSUE-FIXED', triageStatus: 'safe' },
    { status: 'fixed' }
  );
  assert.strictEqual(result.status, 'fixed_and_verified');
  assert.strictEqual(result.sonarResolved, true);
});

test('Verification unavailable is never reported as passed', async () => {
  const missingKey = createVerifier(createSonarMockFetch({ gateStatus: 'OK' }), {
    config: baseConfig({ SONAR_SUBMISSION_PROJECT_KEY: '' })
  });
  const missing = await missingKey.verifySubmissionGate();
  assert.strictEqual(missing.available, false);
  assert.strictEqual(missing.passed, false);
  assert.strictEqual(missing.gateStatus, 'UNAVAILABLE');

  const report = buildRunReport({
    verification: {
      submissionGate: missing,
      targetGate: { available: false, passed: false, gateStatus: 'UNAVAILABLE' },
      issues: [{ key: 'ISSUE-1', status: 'fix_attempted_unverified', verificationAvailable: false }]
    }
  });
  assert.strictEqual(report.qualityGate.submissionPassed, false);
  assert.strictEqual(report.qualityGate.submission, 'UNAVAILABLE');
  assert.ok(report.unverified.some((item) => item.key === 'ISSUE-1'));
});

test('Checkpoint persistence records verification and resume skips a completed analysis', async () => {
  const dir = path.join('state', `test-verify-ckpt-${Date.now()}`);
  fs.mkdirSync(dir, { recursive: true });
  const checkpointMgr = new CheckpointManager({ stateDir: dir });
  const logger = new Logger({ logDir: path.join(dir, 'logs'), consoleEnabled: false });
  let issueLookups = 0;
  const fetchImpl = async (url) => {
    const parsed = new URL(url);
    if (parsed.searchParams.get('issues')) {
      issueLookups += 1;
    }
    return createSonarMockFetch({
      analyses: [{ key: 'analysis-resume', date: '2026-12-22T20:00:00+0000' }],
      gateStatus: 'NONE',
      issues: [
        {
          key: 'AaKfdiBFyhlVb78TS2Su',
          rule: 'javascript:S1523',
          severity: 'CRITICAL',
          component: `${TARGET_KEY}:src/report.js`,
          message: 'eval',
          type: 'VULNERABILITY',
          status: 'OPEN',
          project: TARGET_KEY
        }
      ]
    })(url);
  };

  const orchestrator = new OmegaOrchestrator({
    config: baseConfig({ SONAR_SUBMISSION_PROJECT_KEY: '' }),
    logger,
    checkpointMgr,
    checkpointPath: path.join(dir, 'omega-workflow-checkpoint.json'),
    fetchImpl,
    reportDir: path.join(dir, 'reports'),
    liveFixingAuthorized: false
  });

  const first = await orchestrator.run({ resume: false });
  assert.strictEqual(first.status, 'succeeded');
  const saved = checkpointMgr.loadCheckpoint('AaKfdiBFyhlVb78TS2Su');
  assert.strictEqual(saved.verificationStatus, 'needs_human');
  assert.strictEqual(saved.verificationAnalysisId, 'analysis-resume');
  assert.ok(saved.verificationCompletedAt);
  assert.strictEqual(saved.verificationResult.status, 'needs_human');
  const lookupsAfterFirst = issueLookups;

  const second = await orchestrator.run({ resume: true });
  assert.strictEqual(second.status, 'succeeded');
  assert.strictEqual(issueLookups, lookupsAfterFirst);
  assert.strictEqual(checkpointMgr.loadCheckpoint('AaKfdiBFyhlVb78TS2Su').verificationCompletedAt, saved.verificationCompletedAt);

  await logger.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('Run report is accurate and redacts secrets', async () => {
  const dir = path.join('state', `test-report-${Date.now()}`);
  const report = buildRunReport({
    workflowRunId: 'run-123',
    resumed: true,
    scout: { total: 2, added: 1, updated: 1 },
    triage: { processed: 2, skipped: 0, safe: 1, needsHuman: 1 },
    safety: {
      eligibleForFixer: [{ key: 'ISSUE-SAFE' }],
      blockedFromFixer: [{ key: 'ISSUE-HUMAN' }]
    },
    fixer: {
      fixes: [{
        key: 'ISSUE-SAFE',
        status: 'fixed',
        invokedTirion: true,
        verification: { testsPassed: true, testExitCode: 0, changedFiles: ['src/notes.js'] }
      }]
    },
    verification: {
      submissionGate: {
        available: true,
        passed: false,
        gateStatus: 'NONE',
        projectKey: SUBMISSION_KEY,
        analysisId: 'sub-1'
      },
      targetGate: {
        available: true,
        passed: false,
        gateStatus: 'NONE',
        projectKey: TARGET_KEY,
        analysisId: 'tgt-1'
      },
      issues: [
        { key: 'ISSUE-SAFE', status: 'fix_attempted_unverified', verificationAvailable: true },
        { key: 'ISSUE-HUMAN', status: 'needs_human', verificationAvailable: true }
      ]
    },
    checkpoint: { phase: 'finished', nextNodeIds: [] },
    errors: []
  });

  assert.strictEqual(report.workflowRunId, 'run-123');
  assert.strictEqual(report.scout.total, 2);
  assert.strictEqual(report.triage.safe, 1);
  assert.strictEqual(report.safety.needsHuman, 1);
  assert.strictEqual(report.fixer.attempts, 1);
  assert.deepStrictEqual(report.changedFiles, ['src/notes.js']);
  assert.strictEqual(report.qualityGate.submission, 'NONE');
  assert.strictEqual(report.qualityGate.submissionPassed, false);
  assert.strictEqual(report.sonar.submission.projectKey, SUBMISSION_KEY);
  assert.strictEqual(report.sonar.target.projectKey, TARGET_KEY);
  assert.strictEqual(report.unverified.length, 1);
  assert.strictEqual(report.humanReview.length, 1);
  assert.strictEqual(report.checkpoint.phase, 'finished');
  assert.deepStrictEqual(report.checkpoint.nextNodeIds, []);

  const leaked = {
    ...report,
    SONAR_TOKEN: 'super-secret-token',
    note: 'Authorization Basic super-secret-token'
  };
  const redacted = redactSecrets(leaked, ['super-secret-token']);
  const written = writeRunReport(leaked, { reportDir: dir, secrets: ['super-secret-token'] });
  const json = fs.readFileSync(written.jsonPath, 'utf8');
  const text = fs.readFileSync(written.textPath, 'utf8');
  const human = renderHumanReport(written.report);

  assert.strictEqual(redacted.SONAR_TOKEN, '[REDACTED]');
  assert.ok(!json.includes('super-secret-token'));
  assert.ok(!text.includes('super-secret-token'));
  assert.ok(!human.includes('super-secret-token'));
  assert.match(human, /Workflow run ID: run-123/);
  assert.match(human, /Submission quality gate: NONE/);
  assert.match(human, /Unverified items: 1/);

  fs.rmSync(dir, { recursive: true, force: true });
});
