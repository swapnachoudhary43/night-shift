import test from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { loadConfig, validateConfig } from '../src/config.js';
import { Logger } from '../src/logger.js';
import { CheckpointManager } from '../src/checkpoint.js';

test('Config loading defaults and validation', () => {
  const env = { TARGET_REPO: 'test/repo', SONAR_PROJECT_KEY: 'test-project', SONAR_TOKEN: 'test-token' };
  const config = loadConfig(env);
  assert.strictEqual(config.TARGET_REPO, 'test/repo');
  assert.strictEqual(config.LOG_LEVEL, 'info');

  assert.doesNotThrow(() => validateConfig(config));
  assert.throws(() => validateConfig({ TARGET_REPO: '', SONAR_PROJECT_KEY: 'p', SONAR_TOKEN: 't' }), /TARGET_REPO must be a non-empty string/);
});

test('loadConfig loads .env file correctly with precedence and safe missing handling', () => {
  const testEnvPath = path.join('state', 'test-env-' + Date.now() + '.env');
  fs.mkdirSync(path.dirname(testEnvPath), { recursive: true });
  fs.writeFileSync(testEnvPath, 'TARGET_REPO=env/repo\nSONAR_PROJECT_KEY=env-proj\nSONAR_TOKEN=env-token\nEXISTING_VAR=env-val\n');

  // 1. Loads from .env when env object lacks values
  const env1 = {};
  const config1 = loadConfig(env1, testEnvPath);
  assert.strictEqual(config1.TARGET_REPO, 'env/repo');
  assert.strictEqual(config1.SONAR_PROJECT_KEY, 'env-proj');

  // 2. Existing environment variables take precedence over .env values
  const env2 = { TARGET_REPO: 'explicit/repo' };
  const config2 = loadConfig(env2, testEnvPath);
  assert.strictEqual(config2.TARGET_REPO, 'explicit/repo');
  assert.strictEqual(config2.SONAR_PROJECT_KEY, 'env-proj');

  // 3. Missing .env file is handled safely without throwing
  const nonExistentPath = path.join('state', 'non-existent-' + Date.now() + '.env');
  const env3 = { TARGET_REPO: 'missing/repo', SONAR_PROJECT_KEY: 'p', SONAR_TOKEN: 't' };
  assert.doesNotThrow(() => loadConfig(env3, nonExistentPath));

  // Cleanup
  if (fs.existsSync(testEnvPath)) fs.unlinkSync(testEnvPath);
});

test('Logger writes timestamped JSONL entries', async () => {
  const testRunDir = path.join('runs', 'test-run-' + Date.now());
  const logger = new Logger({ logDir: testRunDir, consoleEnabled: false });
  logger.info('Test log message', { detail: 123 });
  await logger.close();

  assert.ok(fs.existsSync(logger.logFilePath));
  const content = fs.readFileSync(logger.logFilePath, 'utf8').trim();
  const parsed = JSON.parse(content);

  assert.strictEqual(parsed.level, 'info');
  assert.strictEqual(parsed.message, 'Test log message');
  assert.strictEqual(parsed.detail, 123);
  assert.ok(parsed.timestamp);

  // Cleanup
  fs.rmSync(testRunDir, { recursive: true, force: true });
});

test('Logger redacts secrets in messages and nested metadata', async () => {
  const testRunDir = path.join('runs', 'test-run-redact-' + Date.now());
  const logger = new Logger({
    logDir: testRunDir,
    consoleEnabled: false,
    secrets: ['super-secret-token']
  });
  logger.error('Authorization failed for super-secret-token', {
    error: 'Bearer super-secret-token',
    nested: {
      apiKey: 'abcd',
      detail: 'token super-secret-token',
      authorization: 'Basic abcdef'
    }
  });
  await logger.close();

  const content = fs.readFileSync(logger.logFilePath, 'utf8');
  const parsed = JSON.parse(content.trim());
  assert.ok(!content.includes('super-secret-token'));
  assert.strictEqual(parsed.nested.apiKey, '[REDACTED]');
  assert.strictEqual(parsed.nested.authorization, '[REDACTED]');
  assert.match(parsed.message, /Authorization failed/);
  assert.match(parsed.nested.detail, /\[REDACTED\]/);
  assert.ok(parsed.timestamp);
  assert.strictEqual(parsed.level, 'error');

  fs.rmSync(testRunDir, { recursive: true, force: true });
});

test('CheckpointManager atomic writes and safe resume-state loading', async () => {
  const testStateDir = path.join('state', 'test-state-' + Date.now());
  const cm = new CheckpointManager({ stateDir: testStateDir });

  const issueId = 'TEST-123';
  const initialState = { step: 'analyzing', qualityGate: 'pending' };

  await cm.saveCheckpoint(issueId, initialState);

  const loaded = cm.loadCheckpoint(issueId);
  assert.strictEqual(loaded.issueId, issueId);
  assert.strictEqual(loaded.step, 'analyzing');
  assert.strictEqual(loaded.qualityGate, 'pending');
  assert.ok(loaded.updatedAt);

  const checkpoints = cm.listCheckpoints();
  assert.strictEqual(checkpoints.length, 1);
  assert.strictEqual(checkpoints[0].issueId, issueId);

  // Non-existent checkpoint returns null
  assert.strictEqual(cm.loadCheckpoint('NON-EXISTENT'), null);

  // Cleanup
  fs.rmSync(testStateDir, { recursive: true, force: true });
});
