import path from 'node:path';
import { OmegaOrchestrator } from '../src/omega-orchestrator.js';
import { CheckpointManager } from '../src/checkpoint.js';
import { resolveSafePath } from '../src/safe-path.js';

const rawDir = process.argv[2];
if (!rawDir || !/^state[\\/]test-omega-crash-[0-9]+$/.test(rawDir)) {
  throw new Error('crash child requires a working directory under state/test-omega-crash-<timestamp>');
}
const dir = resolveSafePath(rawDir, { label: 'crash child directory' });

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
    key: 'ISSUE-SAFE-OMEGA',
    rule: 'javascript:S1481',
    severity: 'MINOR',
    component: 'swapnachoudhary43_night-shift-ledger:src/notes.js',
    message: 'Unused local variable x',
    type: 'CODE_SMELL',
    status: 'OPEN'
  }
];

const orchestrator = new OmegaOrchestrator({
  config: {
    TARGET_REPO: 'swapnachoudhary43/night-shift-ledger',
    SONAR_TOKEN: 'test-token',
    SONAR_PROJECT_KEY: 'swapnachoudhary43_night-shift-ledger'
  },
  checkpointMgr: new CheckpointManager({ stateDir: dir }),
  checkpointPath: path.join(dir, 'omega-workflow-checkpoint.json'),
  callLogPath: path.join(dir, 'calls.jsonl'),
  hangAfterScout: true,
  reportDir: path.join(dir, 'reports'),
  fetchImpl: async (url) => {
    const parsed = new URL(url);
    if (parsed.pathname.endsWith('/project_analyses/search')) {
      return { ok: true, status: 200, json: async () => ({ analyses: [{ key: 'analysis-1', date: new Date().toISOString() }] }) };
    }
    if (parsed.pathname.endsWith('/qualitygates/project_status')) {
      return { ok: true, status: 200, json: async () => ({ projectStatus: { status: 'NONE', conditions: [] } }) };
    }
    return { ok: true, status: 200, json: async () => ({ total: issues.length, issues }) };
  }
});

await orchestrator.run({ resume: false });
