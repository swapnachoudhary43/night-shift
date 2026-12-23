import fs from 'node:fs';
import path from 'node:path';
import { resolveSafeChildPath, resolveSafePath } from './safe-path.js';

const SECRET_KEY_PATTERN = /(token|secret|password|authorization|api[_-]?key|credential)/i;

export function redactSecrets(value, secrets = []) {
  if (value == null) {
    return value;
  }
  if (typeof value === 'string') {
    let redacted = value;
    for (const secret of secrets.filter(Boolean)) {
      redacted = redacted.split(secret).join('[REDACTED]');
    }
    return redacted.replace(/(Basic|Bearer)\s+[A-Za-z0-9+/=._-]+/gi, '$1 [REDACTED]');
  }
  if (Array.isArray(value)) {
    return value.map((item) => redactSecrets(item, secrets));
  }
  if (typeof value === 'object') {
    const output = {};
    for (const [key, nested] of Object.entries(value)) {
      output[key] = SECRET_KEY_PATTERN.test(key) ? '[REDACTED]' : redactSecrets(nested, secrets);
    }
    return output;
  }
  return value;
}

export function summarizeCheckpoint(saved) {
  if (!saved) {
    return null;
  }
  const checkpoint = saved.checkpoint || saved;
  return {
    workflowRunId: saved.workflowRunId || checkpoint.workflowRunId || null,
    phase: checkpoint.phase || null,
    superstep: checkpoint.superstep ?? null,
    completedNodeIds: checkpoint.completedNodeIds || [],
    nextNodeIds: checkpoint.nextNodeIds || []
  };
}

export function buildRunReport({
  workflowRunId,
  resumed,
  scout,
  triage,
  safety,
  fixer,
  verification,
  checkpoint,
  errors = []
}) {
  const issues = verification?.issues || [];
  const unverified = issues.filter((issue) => issue.status === 'fix_attempted_unverified' || issue.verificationAvailable === false);
  const humanReview = issues.filter((issue) => issue.status === 'needs_human');
  const failed = issues.filter((issue) => issue.status === 'failed');

  return {
    workflowRunId: workflowRunId || null,
    generatedAt: new Date().toISOString(),
    resumed: Boolean(resumed),
    scout: scout || { total: 0, added: 0, updated: 0 },
    triage: triage || { processed: 0, skipped: 0, safe: 0, needsHuman: 0 },
    safety: {
      safe: safety?.eligibleForFixer?.length || 0,
      needsHuman: safety?.blockedFromFixer?.length || 0
    },
    fixer: {
      attempts: fixer?.fixes?.length || 0,
      outcomes: (fixer?.fixes || []).map((item) => ({
        key: item.key,
        status: item.status,
        invokedTirion: Boolean(item.invokedTirion),
        testsPassed: item.verification?.testsPassed ?? null,
        changedFiles: item.verification?.changedFiles || []
      }))
    },
    tests: (fixer?.fixes || []).map((item) => ({
      key: item.key,
      testsPassed: item.verification?.testsPassed ?? null,
      testExitCode: item.verification?.testExitCode ?? null
    })),
    changedFiles: [...new Set((fixer?.fixes || []).flatMap((item) => item.verification?.changedFiles || []))],
    sonar: {
      submission: verification?.submissionGate || { available: false, passed: false, gateStatus: 'UNAVAILABLE' },
      target: verification?.targetGate || { available: false, passed: false, gateStatus: 'UNAVAILABLE' }
    },
    qualityGate: {
      submission: verification?.submissionGate?.gateStatus || 'UNAVAILABLE',
      submissionPassed: verification?.submissionGate?.passed === true,
      target: verification?.targetGate?.gateStatus || 'UNAVAILABLE'
    },
    issues,
    unverified,
    humanReview,
    failed,
    errors,
    checkpoint: summarizeCheckpoint(checkpoint)
  };
}

export function renderHumanReport(report) {
  const lines = [
    'Night Shift run report',
    `Workflow run ID: ${report.workflowRunId || 'unavailable'}`,
    `Resumed: ${report.resumed ? 'yes' : 'no'}`,
    `Scout totals: total=${report.scout.total} added=${report.scout.added} updated=${report.scout.updated}`,
    `Triage totals: processed=${report.triage.processed} skipped=${report.triage.skipped} safe=${report.triage.safe} needsHuman=${report.triage.needsHuman}`,
    `Safe issues: ${report.safety.safe}`,
    `Needs-human issues: ${report.safety.needsHuman}`,
    `Fixer attempts: ${report.fixer.attempts}`,
    `Fixer outcomes: ${report.fixer.outcomes.length ? report.fixer.outcomes.map((item) => `${item.key}:${item.status}`).join(', ') : 'none'}`,
    `Test results: ${report.tests.length ? report.tests.map((item) => `${item.key}:${item.testsPassed === true ? 'passed' : item.testsPassed === false ? 'failed' : 'unavailable'}`).join(', ') : 'none'}`,
    `Changed files: ${report.changedFiles.length ? report.changedFiles.join(', ') : 'none'}`,
    `Submission project: ${report.sonar.submission.projectKey || 'not configured'}`,
    `Submission analysis: ${report.sonar.submission.analysisId || 'unavailable'}`,
    `Submission quality gate: ${report.qualityGate.submission} (passed=${report.qualityGate.submissionPassed})`,
    `Target project: ${report.sonar.target.projectKey || 'unavailable'}`,
    `Target analysis: ${report.sonar.target.analysisId || 'unavailable'}`,
    `Target quality gate: ${report.qualityGate.target}`,
    `Unverified items: ${report.unverified.length}`,
    `Human-review items: ${report.humanReview.length}`,
    `Failed items: ${report.failed.length}`,
    `Errors: ${report.errors.length ? report.errors.join('; ') : 'none'}`,
    `Checkpoint: ${report.checkpoint?.phase || 'unavailable'} / next=${(report.checkpoint?.nextNodeIds || []).join(',') || 'none'}`
  ];
  return `${lines.join('\n')}\n`;
}

export function writeRunReport(report, options = {}) {
  const reportDir = resolveSafePath(options.reportDir || 'runs', { label: 'reportDir' });
  if (!fs.existsSync(reportDir)) {
    fs.mkdirSync(reportDir, { recursive: true });
  }
  const stamp = (report.generatedAt || new Date().toISOString()).replace(/[:.]/g, '-');
  const jsonPath = resolveSafeChildPath(reportDir, options.jsonPath || `report-${stamp}.json`, {
    baseLabel: 'reportDir',
    label: 'jsonPath'
  });
  const textPath = resolveSafeChildPath(reportDir, options.textPath || `report-${stamp}.txt`, {
    baseLabel: 'reportDir',
    label: 'textPath'
  });
  const safeReport = redactSecrets(report, options.secrets || []);
  fs.writeFileSync(jsonPath, `${JSON.stringify(safeReport, null, 2)}\n`, 'utf8');
  fs.writeFileSync(textPath, renderHumanReport(safeReport), 'utf8');
  return { jsonPath, textPath, report: safeReport };
}

export function renderWatchReport(report) {
  const cycles = Array.isArray(report.cycles) ? report.cycles : [];
  const lines = [
    'Night Shift watch report',
    `Status: ${report.status || 'unavailable'}`,
    `Started at: ${report.startedAt || 'unavailable'}`,
    `Planned end: ${report.plannedEndAt || 'unavailable'}`,
    `Ended at: ${report.endedAt || 'unavailable'}`,
    `Duration ms: ${report.durationMs ?? 'unavailable'}`,
    `Interval ms: ${report.intervalMs ?? 'unavailable'}`,
    `Cycle count: ${report.cycleCount ?? 0}`,
    `Successful cycles: ${report.successfulCycles ?? 0}`,
    `Failed cycles: ${report.failedCycles ?? 0}`,
    `Consecutive failures: ${report.consecutiveFailures ?? 0}`,
    `Last cycle: ${report.lastCycleStatus || 'none'}`,
    `Last error: ${report.lastError || 'none'}`,
    `Workflow run IDs: ${(report.workflowRunIds || []).join(', ') || 'none'}`,
    `Submission quality gate: ${report.lastQualityGate?.submission || 'unavailable'}`,
    `Submission quality gate passed: ${report.lastQualityGate?.submissionPassed === true}`,
    `Target quality gate: ${report.lastQualityGate?.target || 'unavailable'}`,
    `Target quality gate passed: ${report.lastQualityGate?.targetPassed === true}`,
    `Verification available: ${report.lastQualityGate?.verificationAvailable === true}`,
    `Live fixing authorized: ${report.liveFixingAuthorized === true ? 'yes' : 'no'}`,
    `Session completed: ${report.status === 'completed'}`,
    `All cycles succeeded: ${report.cycleCount > 0 && report.failedCycles === 0 && report.successfulCycles === report.cycleCount}`,
    `Cycle outcomes: ${cycles.length ? cycles.map((cycle) => `${cycle.cycle}:${cycle.status}`).join(', ') : 'none'}`,
    ...cycles.map((cycle) => (
      `Cycle ${cycle.cycle}: omega=${cycle.omegaStatus || cycle.status || 'unavailable'} verificationAvailable=${cycle.verificationAvailable === true} submission=${cycle.submissionGate || 'unavailable'} submissionPassed=${cycle.submissionPassed === true} target=${cycle.targetGate || 'unavailable'} targetPassed=${cycle.targetPassed === true}`
    )),
    `Errors: ${(report.errors || []).length ? report.errors.join('; ') : 'none'}`
  ];
  return `${lines.join('\n')}\n`;
}

export function writeWatchReport(report, options = {}) {
  const reportDir = resolveSafePath(options.reportDir || 'runs', { label: 'reportDir' });
  if (!fs.existsSync(reportDir)) {
    fs.mkdirSync(reportDir, { recursive: true });
  }
  const stamp = (report.generatedAt || new Date().toISOString()).replace(/[:.]/g, '-');
  const jsonPath = resolveSafeChildPath(reportDir, options.jsonPath || `watch-report-${stamp}.json`, {
    baseLabel: 'reportDir',
    label: 'jsonPath'
  });
  const textPath = resolveSafeChildPath(reportDir, options.textPath || `watch-report-${stamp}.txt`, {
    baseLabel: 'reportDir',
    label: 'textPath'
  });
  const safeReport = redactSecrets(report, options.secrets || []);
  fs.writeFileSync(jsonPath, `${JSON.stringify(safeReport, null, 2)}\n`, 'utf8');
  fs.writeFileSync(textPath, renderWatchReport(safeReport), 'utf8');
  return { jsonPath, textPath, report: safeReport };
}
