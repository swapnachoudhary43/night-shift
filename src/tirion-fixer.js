import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { TriageAgent } from './triage.js';
import { CheckpointManager } from './checkpoint.js';
import { FixVerifier, issueFileFromComponent, snapshotWorkspace } from './fix-verifier.js';

export const TIRION_INVOCATION = Object.freeze({
  command: 'tirion',
  format: 'result-json',
  mode: 'build',
  access: 'workspace',
  permissionMode: 'fail-on-ask'
});

const COMPLETED_FIXER_STATUSES = new Set(['fixed', 'failed', 'timed_out', 'needs_human']);
const LEDGER_MARKERS = ['night-shift-ledger'];

function noopLogger() {
  return {
    info: () => {},
    warn: () => {},
    error: () => {},
    debug: () => {}
  };
}

export function isForbiddenWorkspace(workspaceDir) {
  const resolved = path.resolve(workspaceDir || '');
  return LEDGER_MARKERS.some((marker) => resolved.toLowerCase().includes(marker));
}

export function buildTirionArgs({ workspaceDir, prompt, timeoutSeconds }) {
  return [
    '--cd', workspaceDir,
    '--mode', TIRION_INVOCATION.mode,
    '--access', TIRION_INVOCATION.access,
    '--prompt-permission-mode', TIRION_INVOCATION.permissionMode,
    '--prompt', prompt,
    '--format', TIRION_INVOCATION.format,
    '--timeout', String(timeoutSeconds),
    '--quiet',
    '--ephemeral'
  ];
}

export function buildIssuePrompt(issue) {
  const filePath = issueFileFromComponent(issue.component);
  return [
    'Fix only this one SonarQube issue in the current workspace.',
    `Issue key: ${issue.key || issue.issueId}`,
    `Rule: ${issue.rule || 'unknown'}`,
    `Severity: ${issue.severity || 'unknown'}`,
    `Type: ${issue.type || 'unknown'}`,
    `File: ${filePath || 'unknown'}`,
    `Message: ${issue.message || ''}`,
    'Do not change any other file.',
    'Do not reclassify the issue.',
    'Do not commit, push, or open a pull request.'
  ].join('\n');
}

function parseResultJson(stdout) {
  const text = String(stdout || '').trim();
  if (!text) {
    return null;
  }
  try {
    return JSON.parse(text);
  } catch {
    const start = text.indexOf('{');
    const end = text.lastIndexOf('}');
    if (start >= 0 && end > start) {
      try {
        return JSON.parse(text.slice(start, end + 1));
      } catch {
        return null;
      }
    }
    return null;
  }
}

function runTirionProcess({ spawnImpl, command, args, cwd, timeoutMs }) {
  return new Promise((resolve) => {
    const child = spawnImpl(command, args, {
      cwd,
      windowsHide: true,
      env: process.env
    });

    let stdout = '';
    let stderr = '';
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGTERM');
    }, timeoutMs);

    child.stdout?.on('data', (chunk) => {
      stdout += chunk.toString();
    });
    child.stderr?.on('data', (chunk) => {
      stderr += chunk.toString();
    });
    child.on('error', (err) => {
      clearTimeout(timer);
      resolve({
        exitCode: 1,
        stdout,
        stderr: err.message,
        timedOut: false,
        spawnError: err.message
      });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({
        exitCode: code ?? 1,
        stdout,
        stderr,
        timedOut,
        spawnError: null
      });
    });
  });
}

export class TirionFixer {
  constructor(options = {}) {
    this.logger = options.logger || noopLogger();
    this.checkpointMgr = options.checkpointMgr || new CheckpointManager();
    this.triage = options.triage || new TriageAgent({
      logger: this.logger,
      checkpointMgr: this.checkpointMgr
    });
    this.verifier = options.verifier || new FixVerifier(options.verifierOptions);
    this.spawnImpl = options.spawnImpl || spawn;
    this.timeoutMs = options.timeoutMs || 120000;
    this.workspaceDir = options.workspaceDir || null;
    this.assignedWorkspace = options.assignedWorkspace || this.workspaceDir;
    this.liveFixingAuthorized = Boolean(options.liveFixingAuthorized);
  }

  reject(issue, reason, status = 'needs_human') {
    return {
      key: issue?.key || issue?.issueId || null,
      status,
      reason,
      invokedTirion: false,
      sonarResolved: false
    };
  }

  inspectEligibility(issue) {
    if (!issue) {
      return this.reject(issue, 'Missing issue object.');
    }

    const issueKey = issue.key || issue.issueId;
    if (!issueKey) {
      return this.reject(issue, 'Missing issue key.');
    }

    const persisted = this.checkpointMgr.loadCheckpoint(issueKey) || issue;
    if (!persisted.triageStatus || persisted.triageStatus === 'pending') {
      return this.reject(persisted, 'Missing or stale triage status.');
    }
    if (persisted.triageStatus !== 'safe') {
      return this.reject(persisted, `Issue triageStatus is ${persisted.triageStatus}, not safe.`);
    }

    const classification = this.triage.classifyIssue(persisted);
    if (classification.status !== 'safe') {
      return this.reject(persisted, `Safety recheck failed: ${classification.reason}`);
    }

    return { eligible: true, issue: persisted };
  }

  assertWorkspace() {
    if (!this.workspaceDir || !this.assignedWorkspace) {
      return this.reject(null, 'No isolated workspace was assigned. Live ledger fixing is not authorized.');
    }

    const workspace = path.resolve(this.workspaceDir);
    const assigned = path.resolve(this.assignedWorkspace);
    if (workspace !== assigned) {
      return this.reject(null, 'Fixer workspace does not match the explicitly assigned workspace.');
    }
    if (!fs.existsSync(workspace)) {
      return this.reject(null, 'Assigned workspace does not exist.');
    }
    if (isForbiddenWorkspace(workspace)) {
      return this.reject(null, 'The real night-shift-ledger repository is not an allowed fixer workspace.');
    }
    return { ok: true, workspace };
  }

  async persistOutcome(issueKey, outcome) {
    const existing = this.checkpointMgr.loadCheckpoint(issueKey) || { key: issueKey };
    await this.checkpointMgr.saveCheckpoint(issueKey, {
      ...existing,
      fixerStatus: outcome.status,
      fixerReason: outcome.reason,
      fixerOutcome: outcome,
      fixerCompletedAt: new Date().toISOString(),
      completedWorkflowStep: outcome.status === 'fixed' ? 'fix_applied' : (existing.completedWorkflowStep || 'triaged')
    });
  }

  async fixIssue(issue) {
    const eligibility = this.inspectEligibility(issue);
    if (!eligibility.eligible) {
      this.logger.info('Tirion fixer rejected issue', eligibility);
      return eligibility;
    }

    const persisted = eligibility.issue;
    const issueKey = persisted.key || persisted.issueId;

    if (COMPLETED_FIXER_STATUSES.has(persisted.fixerStatus)) {
      this.logger.info('Skipping already completed fixer outcome', {
        issueKey,
        fixerStatus: persisted.fixerStatus
      });
      return {
        ...(persisted.fixerOutcome || {}),
        key: issueKey,
        status: persisted.fixerStatus,
        reason: persisted.fixerReason || 'Fixer outcome already recorded.',
        skipped: true,
        invokedTirion: false,
        sonarResolved: false
      };
    }

    if (persisted.fixerStatus === 'in_progress') {
      const outcome = this.reject(
        persisted,
        'A previous fix attempt was interrupted or left an uncertain outcome. Marked for human review instead of retrying.'
      );
      await this.persistOutcome(issueKey, outcome);
      return outcome;
    }

    const workspaceCheck = this.assertWorkspace();
    if (!workspaceCheck.ok) {
      const outcome = workspaceCheck;
      await this.persistOutcome(issueKey, { ...outcome, key: issueKey });
      return { ...outcome, key: issueKey };
    }

    if (!this.liveFixingAuthorized) {
      const outcome = this.reject(
        persisted,
        'Live Tirion fixing is not authorized. The issue remains eligible only inside an isolated test workspace.'
      );
      await this.persistOutcome(issueKey, outcome);
      return outcome;
    }

    const workspaceDir = workspaceCheck.workspace;
    const allowedFile = issueFileFromComponent(persisted.component);
    const beforeSnapshot = snapshotWorkspace(workspaceDir);
    const timeoutSeconds = Math.max(1, Math.ceil(this.timeoutMs / 1000));
    const prompt = buildIssuePrompt(persisted);
    const args = buildTirionArgs({ workspaceDir, prompt, timeoutSeconds });

    await this.checkpointMgr.saveCheckpoint(issueKey, {
      ...persisted,
      fixerStatus: 'in_progress',
      fixerStartedAt: new Date().toISOString()
    });

    this.logger.info('Invoking Tirion for a safe issue', {
      issueKey,
      workspaceDir,
      timeoutSeconds,
      command: TIRION_INVOCATION.command,
      args: args.filter((arg) => arg !== prompt)
    });

    const processResult = await runTirionProcess({
      spawnImpl: this.spawnImpl,
      command: TIRION_INVOCATION.command,
      args,
      cwd: workspaceDir,
      timeoutMs: this.timeoutMs
    });

    const structuredOutput = parseResultJson(processResult.stdout);
    const base = {
      key: issueKey,
      invokedTirion: true,
      exitCode: processResult.exitCode,
      structuredOutput,
      stderr: processResult.stderr,
      sonarResolved: false
    };

    if (processResult.timedOut || processResult.exitCode === 143) {
      const outcome = {
        ...base,
        status: 'timed_out',
        reason: 'Tirion exceeded the bounded timeout or exited 143.'
      };
      await this.persistOutcome(issueKey, outcome);
      return outcome;
    }

    if (processResult.exitCode !== 0) {
      const outcome = {
        ...base,
        status: processResult.exitCode === 75 ? 'needs_human' : 'failed',
        reason: `Tirion exited with code ${processResult.exitCode}.`
      };
      await this.persistOutcome(issueKey, outcome);
      return outcome;
    }

    if (!structuredOutput) {
      const outcome = {
        ...base,
        status: 'needs_human',
        reason: 'Tirion exited 0, but structured result-json output was missing or inconclusive.'
      };
      await this.persistOutcome(issueKey, outcome);
      return outcome;
    }

    const verification = await this.verifier.verify({
      workspaceDir,
      beforeSnapshot,
      allowedFiles: allowedFile ? [allowedFile] : []
    });

    const outcome = {
      ...base,
      status: verification.status,
      reason: verification.reason,
      verification
    };
    await this.persistOutcome(issueKey, outcome);
    this.logger.info('Tirion fixer outcome recorded', {
      issueKey,
      status: outcome.status,
      sonarResolved: false
    });
    return outcome;
  }
}
