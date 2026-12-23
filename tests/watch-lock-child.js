import fs from 'node:fs';
import { WatchRunner } from '../src/watch-runner.js';
import { resolveSafePath } from '../src/safe-path.js';

const lockPath = process.argv[2];
const resultPath = process.argv[3];
if (!lockPath || !resultPath) {
  throw new Error('watch-lock-child requires lock and result paths');
}

const safeLock = resolveSafePath(lockPath, { label: 'child lock path' });
const safeResult = resolveSafePath(resultPath, { label: 'child result path' });
const runner = new WatchRunner({
  config: {
    TARGET_REPO: 'swapnachoudhary43/night-shift-ledger',
    SONAR_TOKEN: 'test-token',
    SONAR_PROJECT_KEY: 'swapnachoudhary43_night-shift-ledger'
  },
  lockPath: safeLock,
  sessionPath: `${safeLock}.session.json`,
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
