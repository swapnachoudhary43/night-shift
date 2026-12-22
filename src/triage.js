import { CheckpointManager } from './checkpoint.js';

const SAFE_SEVERITIES = new Set(['MINOR', 'INFO']);
const SAFE_TYPES = new Set(['CODE_SMELL', 'BUG']);
const KNOWN_TYPES = new Set(['CODE_SMELL', 'BUG', 'VULNERABILITY', 'SECURITY_HOTSPOT']);
const SENSITIVE_PATH_SEGMENTS = new Set([
  'auth',
  'authentication',
  'authorization',
  'security',
  'config',
  'secret',
  'secrets',
  'credential',
  'credentials',
  'env',
  'token',
  'tokens',
  'password',
  'passwords',
  'cert',
  'certs',
  'ssl',
  'tls',
  'permission',
  'permissions',
  'session',
  'sessions'
]);
const SENSITIVE_TEXT_KEYWORDS = [
  'eval',
  'dynamic code execution',
  'dynamic injection',
  'dynamic execution',
  'functionconstructor',
  'authentication',
  'authorization',
  'secret',
  'password',
  'credential',
  'public api',
  'injection'
];

function pathSegments(value) {
  return String(value || '')
    .toLowerCase()
    .split(/[^a-z0-9.]+/)
    .filter(Boolean);
}

export class TriageAgent {
  constructor(options = {}) {
    this.logger = options.logger || {
      info: () => {},
      warn: () => {},
      error: () => {},
      debug: () => {}
    };
    this.checkpointMgr = options.checkpointMgr || new CheckpointManager();
  }

  /**
   * Classify a single issue object and return { status, reason }
   * status: 'safe' | 'needs-human'
   */
  classifyIssue(issue) {
    if (!issue) {
      return {
        status: 'needs-human',
        reason: 'Invalid or null issue object provided.'
      };
    }

    const severity = (issue.severity || '').toUpperCase();
    const type = (issue.type || '').toUpperCase();
    const message = (issue.message || '').toLowerCase();
    const rule = (issue.rule || '').toLowerCase();
    const component = issue.component || '';
    const filePath = issue.filePath || issue.file || '';

    if (severity === 'CRITICAL' || severity === 'BLOCKER') {
      return {
        status: 'needs-human',
        reason: `Issue severity is ${issue.severity}, which requires human review.`
      };
    }

    if (type === 'VULNERABILITY' || type === 'SECURITY_HOTSPOT') {
      return {
        status: 'needs-human',
        reason: `Issue is security-related (type: ${issue.type}).`
      };
    }

    if (!severity || !SAFE_SEVERITIES.has(severity)) {
      return {
        status: 'needs-human',
        reason: `Uncertain classification: only clearly low-risk MINOR or INFO issues may be safe. Severity ${issue.severity || 'none'} requires human review.`
      };
    }

    if (!type || !KNOWN_TYPES.has(type)) {
      return {
        status: 'needs-human',
        reason: `Uncertain classification due to unrecognized or missing issue type (${issue.type || 'none'}).`
      };
    }

    if (!component && !filePath) {
      return {
        status: 'needs-human',
        reason: 'Uncertain classification because the issue file path is missing.'
      };
    }

    const segments = [...pathSegments(component), ...pathSegments(filePath)];
    for (const segment of segments) {
      const normalized = segment.replace(/^\./, '');
      if (SENSITIVE_PATH_SEGMENTS.has(segment) || SENSITIVE_PATH_SEGMENTS.has(normalized) || segment === '.env' || segment.startsWith('.env')) {
        return {
          status: 'needs-human',
          reason: `Issue component/file path touches sensitive area ('${segment}').`
        };
      }
    }

    if (rule.includes('security') || message.includes('security') || message.includes('vulnerability')) {
      return {
        status: 'needs-human',
        reason: 'Issue is security-related (rule/message indicates security concern).'
      };
    }

    for (const keyword of SENSITIVE_TEXT_KEYWORDS) {
      if (message.includes(keyword) || rule.includes(keyword)) {
        return {
          status: 'needs-human',
          reason: `Issue involves sensitive keyword or area ('${keyword}').`
        };
      }
    }

    if (SAFE_TYPES.has(type) && SAFE_SEVERITIES.has(severity)) {
      return {
        status: 'safe',
        reason: `Issue type ${issue.type} with severity ${issue.severity} is small, isolated, and suitable for automated remediation.`
      };
    }

    return {
      status: 'needs-human',
      reason: `Uncertain classification case for issue type '${issue.type}' and severity '${issue.severity}'. Defaulting to human review.`
    };
  }

  /**
   * Triage all pending checkpoints or a specific list of issues.
   * Reads existing checkpoints from CheckpointManager, classifies each,
   * saves classification and reason in checkpoint without overwriting completed workflow steps.
   */
  async triageQueue(issues = null) {
    this.logger.info('Starting Triage Agent run');

    let issuesToProcess = issues;
    if (!issuesToProcess) {
      const checkpoints = this.checkpointMgr.listCheckpoints();
      issuesToProcess = checkpoints.filter((checkpoint) => {
        const id = checkpoint.issueId || checkpoint.key;
        return id && id !== 'PIPELINE';
      });
    }

    let safeCount = 0;
    let needsHumanCount = 0;
    let processedCount = 0;
    let skippedCount = 0;

    for (const item of issuesToProcess) {
      const issueKey = item.key || item.issueId;
      if (!issueKey || issueKey === 'PIPELINE') {
        continue;
      }

      const existing = this.checkpointMgr.loadCheckpoint(issueKey) || item;

      const hasCompletedWorkflow =
        existing.status === 'completed' ||
        existing.status === 'fixed' ||
        existing.completed === true ||
        existing.completedWorkflowStep === 'fix_applied' ||
        existing.completedWorkflowStep === 'completed';

      const hasCompletedTriage = Boolean(existing.triageStatus) && existing.triageStatus !== 'pending';

      if (hasCompletedWorkflow || hasCompletedTriage) {
        skippedCount++;
        this.logger.debug('Skipping already triaged or completed issue', {
          issueKey,
          triageStatus: existing.triageStatus,
          completedStep: existing.completedWorkflowStep
        });
        continue;
      }

      const classification = this.classifyIssue(existing);

      await this.checkpointMgr.saveCheckpoint(issueKey, {
        ...existing,
        triageStatus: classification.status,
        triageReason: classification.reason,
        triagedAt: new Date().toISOString(),
        completedWorkflowStep: existing.completedWorkflowStep || 'triaged'
      });

      processedCount++;
      if (classification.status === 'safe') {
        safeCount++;
      } else {
        needsHumanCount++;
      }

      this.logger.debug('Triaged issue', { issueKey, status: classification.status, reason: classification.reason });
    }

    const stats = { processed: processedCount, skipped: skippedCount, safe: safeCount, needsHuman: needsHumanCount };
    this.logger.info('Triage Agent run completed successfully', stats);
    return stats;
  }
}
