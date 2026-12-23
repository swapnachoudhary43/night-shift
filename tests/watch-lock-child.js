import fs from 'node:fs';
import path from 'node:path';
import { WatchRunner } from '../src/watch-runner.js';
import { isPathInside, resolveSafeChildPath, resolveSafePath } from '../src/safe-path.js';

const WATCH_TEST_DIR_PATTERN = /^test-watch-[A-Za-z0-9._-]+$/;
const LOCK_FILE_NAME = 'watch-session.lock';
const RESULT_FILE_PATTERN = /^result-[ab]\.txt$/;

function reject(label, reason) {
  throw new Error(`Invalid ${label}: ${reason}`);
}

function resolveWatchTestFile(rawPath, label, expectedName) {
  if (typeof rawPath !== 'string' || rawPath.trim() === '') {
    reject(label, 'expected a non-empty string.');
  }
  if (rawPath.includes('\0') || rawPath.includes('..')) {
    reject(label, 'path traversal or an unexpected filename was rejected.');
  }

  const safePath = resolveSafePath(rawPath, { label });
  const stateDir = resolveSafePath('state', { label: 'state directory' });
  const parentDir = path.dirname(safePath);
  const parentName = path.basename(parentDir);
  const baseName = path.basename(safePath);

  const stateParent = resolveSafePath(path.dirname(parentDir), { label: 'state directory' });
  if (stateParent !== stateDir || !isPathInside(stateDir, parentDir) || !isPathInside(parentDir, safePath)) {
    reject(label, 'path must stay inside a state/test-watch-* directory.');
  }
  if (!WATCH_TEST_DIR_PATTERN.test(parentName)) {
    reject(label, 'path must stay inside a state/test-watch-* directory.');
  }
  if (expectedName instanceof RegExp ? !expectedName.test(baseName) : baseName !== expectedName) {
    reject(label, 'unexpected filename was rejected.');
  }
  if (baseName.includes('/') || baseName.includes('\\') || baseName === '.' || baseName === '..') {
    reject(label, 'unexpected filename was rejected.');
  }

  const trustedDir = resolveSafeChildPath(stateDir, parentName, {
    baseLabel: 'state directory',
    label: 'watch test directory'
  });
  return resolveSafeChildPath(trustedDir, baseName, {
    baseLabel: 'watch test directory',
    label
  });
}

const lockPath = process.argv[2];
const resultPath = process.argv[3];
if (!lockPath || !resultPath) {
  throw new Error('watch-lock-child requires lock and result paths');
}

const safeLock = resolveWatchTestFile(lockPath, 'child lock path', LOCK_FILE_NAME);
const safeResult = resolveWatchTestFile(resultPath, 'child result path', RESULT_FILE_PATTERN);
if (path.dirname(safeLock) !== path.dirname(safeResult)) {
  throw new Error('watch-lock-child lock and result paths must share one watch-test directory');
}

const runner = new WatchRunner({
  config: {
    TARGET_REPO: 'swapnachoudhary43/night-shift-ledger',
    SONAR_TOKEN: 'test-token',
    SONAR_PROJECT_KEY: 'swapnachoudhary43_night-shift-ledger'
  },
  lockPath: safeLock,
  sessionPath: resolveSafeChildPath(path.dirname(safeLock), 'watch-session.json', {
    baseLabel: 'watch test directory',
    label: 'child session path'
  }),
  reportDir: 'runs',
  handleSignals: false,
  allowShortInterval: true,
  durationMs: 10,
  intervalMs: 10,
  orchestrator: {
    liveFixingAuthorized: false,
    fixer: { liveFixingAuthorized: false },
    async run() {
      return { status: 'succeeded', workflowRunId: 'lock-child', output: {} };
    }
  }
});

try {
  runner.acquireLock();
  fs.writeFileSync(safeResult, 'acquired\n', 'utf8');
  await new Promise((resolve) => setTimeout(resolve, 1000));
  runner.releaseLock();
} catch (err) {
  fs.writeFileSync(safeResult, `blocked:${err.message}\n`, 'utf8');
}
