import test from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CheckpointManager } from '../src/checkpoint.js';
import { readSavedOmegaCheckpoint } from '../src/omega-orchestrator.js';
import { writeRunReport } from '../src/run-report.js';
import { resolveSafePath } from '../src/safe-path.js';
import { startCli } from '../src/index.js';
import { listWorkspaceFiles, diffSnapshots } from '../src/fix-verifier.js';

function makeTempDir(name) {
  const dir = path.join('state', `test-safe-${name}-${Date.now()}`);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

test('resolveSafePath rejects ../ traversal, Windows traversal, and unexpected absolute paths', () => {
  assert.throws(() => resolveSafePath('../outside'), /path traversal|unexpected absolute path/);
  assert.throws(() => resolveSafePath('state/../../outside'), /path traversal|unexpected absolute path/);
  assert.throws(() => resolveSafePath('..\\..\\Windows\\Temp'), /path traversal|unexpected absolute path/);
  assert.throws(() => resolveSafePath(path.join('state', '..', '..', 'outside')), /path traversal|unexpected absolute path/);

  const outside = path.join(os.tmpdir(), `night-shift-escape-${Date.now()}`);
  assert.throws(() => resolveSafePath(outside), /path traversal|unexpected absolute path/);
  assert.throws(() => resolveSafePath(''), /non-empty string/);
  assert.throws(() => resolveSafePath('state/\0bad'), /null bytes/);
});

test('resolveSafePath allows valid nested paths and legitimate custom directories', () => {
  const nested = resolveSafePath(path.join('state', 'custom', 'nested'));
  assert.ok(nested.startsWith(path.resolve('state')));

  const customState = makeTempDir('custom-dir');
  const resolved = resolveSafePath(customState);
  assert.strictEqual(resolved, path.resolve(customState));

  const absoluteInside = resolveSafePath(path.resolve('runs'));
  assert.strictEqual(absoluteInside, path.resolve('runs'));

  fs.rmSync(customState, { recursive: true, force: true });
});

test('Checkpoint save, load, and list reject unsafe state directories and keep valid nested directories', async () => {
  assert.throws(() => new CheckpointManager({ stateDir: '../escape-state' }), /path traversal|unexpected absolute path/);
  assert.throws(() => new CheckpointManager({ stateDir: '..\\escape-state' }), /path traversal|unexpected absolute path/);
  assert.throws(() => new CheckpointManager({ stateDir: path.join(os.tmpdir(), 'night-shift-escape-state') }), /path traversal|unexpected absolute path/);

  const nestedDir = path.join('state', `test-safe-nested-${Date.now()}`, 'checkpoints');
  const manager = new CheckpointManager({ stateDir: nestedDir });
  await manager.saveCheckpoint('ISSUE-SAFE', { key: 'ISSUE-SAFE', triageStatus: 'safe' });

  const loaded = manager.loadCheckpoint('ISSUE-SAFE');
  assert.strictEqual(loaded.key, 'ISSUE-SAFE');
  assert.strictEqual(manager.listCheckpoints().length, 1);
  assert.ok(manager.getCheckpointPath('ISSUE-SAFE').startsWith(path.resolve(nestedDir)));

  fs.rmSync(path.join('state', path.basename(path.dirname(nestedDir))), { recursive: true, force: true });
});

test('Omega checkpoint reads reject traversal and accept a legitimate custom checkpoint path', () => {
  assert.throws(() => readSavedOmegaCheckpoint('../omega-workflow-checkpoint.json'), /path traversal|unexpected absolute path/);
  assert.throws(() => readSavedOmegaCheckpoint('..\\omega-workflow-checkpoint.json'), /path traversal|unexpected absolute path/);
  assert.throws(
    () => readSavedOmegaCheckpoint(path.join(os.tmpdir(), 'omega-workflow-checkpoint.json')),
    /path traversal|unexpected absolute path/
  );

  const dir = makeTempDir('omega-ckpt');
  const checkpointPath = path.join(dir, 'omega-workflow-checkpoint.json');
  fs.writeFileSync(checkpointPath, JSON.stringify({ workflowRunId: 'run-safe', checkpoint: { phase: 'finished' } }));
  const saved = readSavedOmegaCheckpoint(checkpointPath);
  assert.strictEqual(saved.workflowRunId, 'run-safe');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('Report writes reject unsafe report directories and output paths', () => {
  const report = { generatedAt: '2026-12-23T00:00:00.000Z', scout: { total: 0, added: 0, updated: 0 }, triage: { processed: 0, skipped: 0, safe: 0, needsHuman: 0 }, safety: { safe: 0, needsHuman: 0 }, fixer: { attempts: 0, outcomes: [] }, tests: [], changedFiles: [], sonar: { submission: {}, target: {} }, qualityGate: { submission: 'UNAVAILABLE', submissionPassed: false, target: 'UNAVAILABLE' }, unverified: [], humanReview: [], failed: [], errors: [], checkpoint: null };

  assert.throws(() => writeRunReport(report, { reportDir: '../escape-reports' }), /path traversal|unexpected absolute path/);
  assert.throws(() => writeRunReport(report, { reportDir: '..\\escape-reports' }), /path traversal|unexpected absolute path/);
  assert.throws(() => writeRunReport(report, { reportDir: path.join(os.tmpdir(), 'escape-reports') }), /path traversal|unexpected absolute path/);

  const customDir = makeTempDir('reports');
  assert.throws(
    () => writeRunReport(report, { reportDir: customDir, jsonPath: path.join('..', 'escape.json') }),
    /path traversal|unexpected absolute path/
  );
  assert.throws(
    () => writeRunReport(report, { reportDir: customDir, textPath: '..\\escape.txt' }),
    /path traversal|unexpected absolute path/
  );

  const written = writeRunReport(report, { reportDir: customDir });
  assert.ok(fs.existsSync(written.jsonPath));
  assert.ok(fs.existsSync(written.textPath));
  assert.ok(written.jsonPath.startsWith(path.resolve(customDir)));

  const rewritten = writeRunReport(report, {
    reportDir: customDir,
    jsonPath: written.jsonPath,
    textPath: written.textPath
  });
  assert.strictEqual(rewritten.jsonPath, written.jsonPath);

  fs.rmSync(customDir, { recursive: true, force: true });
});

test('Symlink and dangling junction escapes are rejected', async () => {
  const root = makeTempDir('symlink');
  const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'night-shift-link-'));
  const liveJunction = path.join(root, 'live-junction');
  const danglingJunction = path.join(root, 'dangling-junction');
  const missingTarget = path.join(outsideDir, 'missing-target');

  fs.symlinkSync(outsideDir, liveJunction, 'junction');
  fs.symlinkSync(missingTarget, danglingJunction, 'junction');

  assert.throws(() => resolveSafePath(liveJunction), /symlink escape/);
  assert.throws(() => new CheckpointManager({ stateDir: liveJunction }), /symlink escape/);
  assert.throws(() => resolveSafePath(danglingJunction), /dangling symlink|symlink escape/);
  assert.throws(() => new CheckpointManager({ stateDir: danglingJunction }), /dangling symlink|symlink escape/);

  fs.rmSync(root, { recursive: true, force: true });
  fs.rmSync(outsideDir, { recursive: true, force: true });
});

test('Workspace sorting uses deterministic localeCompare order', () => {
  const dir = makeTempDir('sort');
  fs.writeFileSync(path.join(dir, 'b.js'), 'b');
  fs.writeFileSync(path.join(dir, 'a.js'), 'a');
  const files = listWorkspaceFiles(dir);
  assert.deepStrictEqual(files, ['a.js', 'b.js']);
  assert.deepStrictEqual(diffSnapshots({ 'b.js': '1', 'a.js': '1' }, { 'b.js': '2', 'a.js': '1' }), ['b.js']);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('startCli handles a rejected main Promise and cleanup-style failures', async () => {
  const previous = process.exitCode;
  process.exitCode = 0;
  await startCli(async () => {
    throw new Error('main rejected');
  });
  assert.strictEqual(process.exitCode, 1);

  process.exitCode = 0;
  await startCli(async () => {
    try {
      throw new Error('work failed');
    } finally {
      throw new Error('cleanup failed');
    }
  });
  assert.strictEqual(process.exitCode, 1);
  process.exitCode = previous;
});
