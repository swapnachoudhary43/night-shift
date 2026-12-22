import test from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { SonarScout } from '../src/scout.js';
import { CheckpointManager } from '../src/checkpoint.js';
import { Logger } from '../src/logger.js';

test('SonarScout validates configuration and missing credentials/project key', () => {
  const scoutMissingToken = new SonarScout({
    config: { TARGET_REPO: 'org/repo', SONAR_PROJECT_KEY: 'proj' }
  });
  assert.throws(() => scoutMissingToken.validateEnvironment(), /SONAR_TOKEN must be a non-empty string/);

  const scoutMissingProject = new SonarScout({
    config: { TARGET_REPO: 'org/repo', SONAR_TOKEN: 'token123' }
  });
  assert.throws(() => scoutMissingProject.validateEnvironment(), /SONAR_PROJECT_KEY must be a non-empty string/);
});

test('SonarScout fetches issues successfully with pagination and normalized records', async () => {
  let callCount = 0;
  const mockFetch = async (url) => {
    callCount++;
    if (callCount === 1) {
      assert.ok(url.includes('p=1'));
      return {
        ok: true,
        status: 200,
        json: async () => ({
          total: 3,
          issues: [
            { key: 'ISSUE-001', rule: 'js:S123', severity: 'MAJOR', component: 'src/a.js', message: 'Fix bug A', type: 'BUG', status: 'OPEN' },
            { key: 'ISSUE-002', rule: 'js:S456', severity: 'MINOR', component: 'src/b.js', message: 'Fix bug B', type: 'CODE_SMELL', status: 'OPEN' }
          ]
        })
      };
    } else {
      assert.ok(url.includes('p=2'));
      return {
        ok: true,
        status: 200,
        json: async () => ({
          total: 3,
          issues: [
            { key: 'ISSUE-003', rule: 'js:S789', severity: 'CRITICAL', component: 'src/c.js', message: 'Fix bug C', type: 'VULNERABILITY', status: 'OPEN' }
          ]
        })
      };
    }
  };

  const testStateDir = path.join('state', 'test-scout-' + Date.now());
  const checkpointMgr = new CheckpointManager({ stateDir: testStateDir });
  const testLogger = new Logger({ logDir: path.join('runs', 'test-log-' + Date.now()), consoleEnabled: false });

  const scout = new SonarScout({
    config: {
      TARGET_REPO: 'org/repo',
      SONAR_TOKEN: 'secret-token',
      SONAR_PROJECT_KEY: 'my-project',
      SONAR_PAGE_SIZE: 2
    },
    fetchImpl: mockFetch,
    checkpointMgr,
    logger: testLogger
  });

  const { issues, queueStats } = await scout.scoutAndQueue();

  assert.strictEqual(issues.length, 3);
  assert.strictEqual(issues[0].key, 'ISSUE-001');
  assert.strictEqual(issues[0].rule, 'js:S123');
  assert.strictEqual(issues[0].severity, 'MAJOR');
  assert.strictEqual(issues[0].component, 'src/a.js');
  assert.strictEqual(issues[0].message, 'Fix bug A');
  assert.strictEqual(issues[0].type, 'BUG');
  assert.strictEqual(issues[0].status, 'OPEN');

  assert.strictEqual(queueStats.added, 3);
  assert.strictEqual(queueStats.total, 3);

  // Verify triage status is initialized as pending
  const cp1 = checkpointMgr.loadCheckpoint('ISSUE-001');
  assert.strictEqual(cp1.triageStatus, 'pending');

  // Cleanup
  await testLogger.close();
  fs.rmSync(testStateDir, { recursive: true, force: true });
  fs.rmSync(testLogger.logFilePath, { force: true });
  try { fs.rmdirSync(path.dirname(testLogger.logFilePath)); } catch {}
});

test('SonarScout handles API errors and invalid responses explicitly', async () => {
  const mockFetchError = async () => ({
    ok: false,
    status: 401,
    statusText: 'Unauthorized',
    text: async () => 'Invalid credentials'
  });

  const scout = new SonarScout({
    config: {
      TARGET_REPO: 'org/repo',
      SONAR_TOKEN: 'bad-token',
      SONAR_PROJECT_KEY: 'my-project'
    },
    fetchImpl: mockFetchError
  });

  await assert.rejects(
    async () => await scout.fetchIssues(),
    /SonarCloud API error: HTTP 401 Unauthorized - Invalid credentials/
  );

  const mockFetchInvalidJson = async () => ({
    ok: true,
    status: 200,
    json: async () => { throw new Error('Bad JSON'); }
  });

  const scoutInvalidJson = new SonarScout({
    config: {
      TARGET_REPO: 'org/repo',
      SONAR_TOKEN: 'token',
      SONAR_PROJECT_KEY: 'proj'
    },
    fetchImpl: mockFetchInvalidJson
  });

  await assert.rejects(
    async () => await scoutInvalidJson.fetchIssues(),
    /Invalid JSON response from SonarCloud API/
  );
});

test('SonarScout handles network failures explicitly', async () => {
  const mockFetchNetworkFailure = async () => {
    throw new Error('ENOTFOUND sonarcloud.io');
  };

  const scout = new SonarScout({
    config: {
      TARGET_REPO: 'org/repo',
      SONAR_TOKEN: 'token',
      SONAR_PROJECT_KEY: 'proj'
    },
    fetchImpl: mockFetchNetworkFailure
  });

  await assert.rejects(
    async () => await scout.fetchIssues(),
    /Network failure while connecting to SonarCloud API: ENOTFOUND sonarcloud.io/
  );
});

test('SonarScout avoids duplicate issue keys and preserves existing queue entries', async () => {
  const mockFetch = async () => ({
    ok: true,
    status: 200,
    json: async () => ({
      total: 1,
      issues: [
        { key: 'ISSUE-DUPLICATE', rule: 'js:S111', severity: 'LOW', component: 'src/d.js', message: 'Old message', type: 'CODE_SMELL', status: 'OPEN' }
      ]
    })
  });

  const testStateDir = path.join('state', 'test-queue-' + Date.now());
  const checkpointMgr = new CheckpointManager({ stateDir: testStateDir });

  // Pre-populate with custom triageStatus (e.g. 'in_progress')
  await checkpointMgr.saveCheckpoint('ISSUE-DUPLICATE', {
    key: 'ISSUE-DUPLICATE',
    triageStatus: 'in_progress',
    customField: 'preserved'
  });

  const scout = new SonarScout({
    config: {
      TARGET_REPO: 'org/repo',
      SONAR_TOKEN: 'token',
      SONAR_PROJECT_KEY: 'proj'
    },
    fetchImpl: mockFetch,
    checkpointMgr
  });

  const { queueStats } = await scout.scoutAndQueue();
  assert.strictEqual(queueStats.added, 0);
  assert.strictEqual(queueStats.updated, 1);

  // Verify existing queue entry properties (triageStatus and customField) are preserved while metadata updated
  const updatedCp = checkpointMgr.loadCheckpoint('ISSUE-DUPLICATE');
  assert.strictEqual(updatedCp.triageStatus, 'in_progress');
  assert.strictEqual(updatedCp.customField, 'preserved');
  assert.strictEqual(updatedCp.rule, 'js:S111');
  assert.strictEqual(updatedCp.message, 'Old message');

  // Cleanup
  fs.rmSync(testStateDir, { recursive: true, force: true });
});
