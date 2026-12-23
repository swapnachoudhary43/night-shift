import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  AgentWorkflowRunner,
  OmegaRuntime,
  ProviderRegistry,
  ToolRegistry,
  defineWorkflow,
  inputStep,
  outputStep,
  tool,
  toolStep
} from '@future-agi/omega-core';
import { SonarScout } from './scout.js';
import { TriageAgent } from './triage.js';
import { CheckpointManager } from './checkpoint.js';
import { TirionFixer } from './tirion-fixer.js';
import { SonarCloudVerifier, isFatalAuthVerification } from './sonar-verifier.js';
import { buildRunReport, writeRunReport } from './run-report.js';
import { resolveSafePath } from './safe-path.js';

export const OMEGA_WORKFLOW_ID = 'night-shift-scout-triage-fix-verify';
export const DEFAULT_OMEGA_CHECKPOINT_PATH = path.join('state', 'omega-workflow-checkpoint.json');

const SKIP_CHECKPOINT_IDS = new Set(['PIPELINE', 'OMEGA']);

function noopLogger() {
  return {
    info: () => {},
    warn: () => {},
    error: () => {},
    debug: () => {}
  };
}

function safeCheckpointPath(checkpointPath = DEFAULT_OMEGA_CHECKPOINT_PATH) {
  return resolveSafePath(checkpointPath, { label: 'checkpointPath' });
}

function atomicWriteJson(filePath, value) {
  const safePath = safeCheckpointPath(filePath);
  const dir = path.dirname(safePath);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
  const tempPath = resolveSafePath(`${safePath}.${Date.now()}.${crypto.randomUUID()}.tmp`, {
    label: 'checkpoint temp path'
  });
  fs.writeFileSync(tempPath, JSON.stringify(value, null, 2), 'utf8');
  fs.renameSync(tempPath, safePath);
}

export function readSavedOmegaCheckpoint(checkpointPath = DEFAULT_OMEGA_CHECKPOINT_PATH) {
  const safePath = safeCheckpointPath(checkpointPath);
  if (!fs.existsSync(safePath)) {
    return null;
  }
  return JSON.parse(fs.readFileSync(safePath, 'utf8'));
}

export function isIssueCheckpoint(checkpoint) {
  const id = checkpoint?.issueId || checkpoint?.key;
  return Boolean(id) && !SKIP_CHECKPOINT_IDS.has(id);
}

/**
 * Only issues that remain explicitly safe after a fresh classification may proceed
 * to a future fixer. This stage never edits code.
 */
export function selectFixerCandidates(checkpointMgr, triageAgent) {
  const eligibleForFixer = [];
  const blockedFromFixer = [];

  for (const issue of checkpointMgr.listCheckpoints()) {
    if (!isIssueCheckpoint(issue)) {
      continue;
    }

    const issueKey = issue.key || issue.issueId;
    const classification = triageAgent.classifyIssue(issue);
    const recordedSafe = issue.triageStatus === 'safe';
    const stillSafe = classification.status === 'safe';

    if (recordedSafe && stillSafe) {
      eligibleForFixer.push({
        key: issueKey,
        triageStatus: issue.triageStatus,
        severity: issue.severity,
        type: issue.type,
        component: issue.component
      });
    } else {
      blockedFromFixer.push({
        key: issueKey,
        triageStatus: issue.triageStatus || 'pending',
        reason: recordedSafe
          ? `Recorded safe, but current classification is needs-human: ${classification.reason}`
          : (issue.triageReason || classification.reason)
      });
    }
  }

  return {
    eligibleForFixer,
    blockedFromFixer,
    fixerImplemented: true
  };
}

export function createNightShiftWorkflow() {
  return defineWorkflow({
    id: OMEGA_WORKFLOW_ID,
    name: 'Night Shift Scout Triage',
    steps: [
      inputStep(),
      toolStep('scout', 'scout_issues', {
        arguments: { targetRepo: '{{input.targetRepo}}' },
        retry: { maxAttempts: 2, backoffMs: 20 }
      }),
      toolStep('triage', 'triage_issues', {
        arguments: { scouted: '{{nodes.scout.content.total}}' }
      }),
      toolStep('safety', 'enforce_safety_boundary', {
        arguments: { triaged: '{{nodes.triage.content.processed}}' }
      }),
      toolStep('fixer', 'fix_safe_issues', {
        arguments: { eligibleCount: '{{nodes.triage.content.processed}}' }
      }),
      toolStep('verify', 'verify_and_report', {
        arguments: { attempted: '{{nodes.triage.content.processed}}' }
      }),
      outputStep('final', { inputFrom: 'nodes.verify.content' })
    ]
  }).workflow;
}

export function createCheckpointEventHandler({ checkpointPath, logger }) {
  return (event) => {
    if (event.kind === 'workflow.checkpointed') {
      atomicWriteJson(checkpointPath, {
        workflowRunId: event.workflowRunId,
        checkpoint: event.checkpoint
      });
      fs.appendFileSync(
        resolveSafePath(`${safeCheckpointPath(checkpointPath)}.jsonl`, { label: 'checkpoint history path' }),
        `${JSON.stringify({
          workflowRunId: event.workflowRunId,
          phase: event.checkpoint.phase,
          superstep: event.checkpoint.superstep,
          completedNodeIds: event.checkpoint.completedNodeIds,
          nextNodeIds: event.checkpoint.nextNodeIds
        })}\n`,
        'utf8'
      );
      logger.info('Omega checkpoint event saved', {
        workflowRunId: event.workflowRunId,
        phase: event.checkpoint.phase,
        superstep: event.checkpoint.superstep,
        completedNodeIds: event.checkpoint.completedNodeIds,
        nextNodeIds: event.checkpoint.nextNodeIds
      });
      return;
    }

    if (event.kind === 'workflow.started') {
      logger.info('Omega workflow started', {
        workflowRunId: event.workflowRunId,
        workflowId: event.workflowId
      });
      return;
    }

    if (event.kind === 'workflow.step.finished' || event.kind === 'workflow.step.failed') {
      logger.info('Omega workflow step outcome', {
        workflowRunId: event.workflowRunId,
        kind: event.kind,
        nodeId: event.nodeId,
        error: event.error
      });
      return;
    }

    if (event.kind === 'workflow.failed') {
      logger.error('Omega workflow failed', {
        workflowRunId: event.workflowRunId,
        error: event.error
      });
    }
  };
}

export class OmegaOrchestrator {
  constructor(options = {}) {
    this.config = options.config || {};
    this.logger = options.logger || noopLogger();
    this.checkpointMgr = options.checkpointMgr || new CheckpointManager();
    this.checkpointPath = safeCheckpointPath(options.checkpointPath || DEFAULT_OMEGA_CHECKPOINT_PATH);
    this.fetchImpl = options.fetchImpl;
    this.hangAfterScout = Boolean(options.hangAfterScout);
    this.callLogPath = options.callLogPath ? resolveSafePath(options.callLogPath, { label: 'callLogPath' }) : null;
    this.scout = options.scout || new SonarScout({
      config: this.config,
      logger: this.logger,
      checkpointMgr: this.checkpointMgr,
      fetchImpl: this.fetchImpl
    });
    this.triage = options.triage || new TriageAgent({
      logger: this.logger,
      checkpointMgr: this.checkpointMgr
    });
    this.fixer = options.fixer || new TirionFixer({
      logger: this.logger,
      checkpointMgr: this.checkpointMgr,
      triage: this.triage,
      workspaceDir: options.workspaceDir || this.config.FIXER_WORKSPACE || null,
      assignedWorkspace: options.assignedWorkspace || options.workspaceDir || this.config.FIXER_WORKSPACE || null,
      liveFixingAuthorized: Boolean(options.liveFixingAuthorized),
      spawnImpl: options.spawnImpl,
      timeoutMs: options.fixerTimeoutMs
    });
    this.verifier = options.verifier || new SonarCloudVerifier({
      config: this.config,
      logger: this.logger,
      fetchImpl: options.sonarFetchImpl || this.fetchImpl,
      maxAnalysisAgeMs: options.maxAnalysisAgeMs
    });
    this.reportDir = resolveSafePath(options.reportDir || 'runs', { label: 'reportDir' });
    this.lastStageOutputs = {};
  }

  recordCall(name) {
    if (!this.callLogPath) {
      return;
    }
    fs.appendFileSync(resolveSafePath(this.callLogPath, { label: 'callLogPath' }), `${JSON.stringify({ name, at: new Date().toISOString() })}\n`, 'utf8');
  }

  createTools() {
    const scoutTool = tool({
      name: 'scout_issues',
      description: 'Fetch unresolved SonarQube issues and persist them to the issue queue.',
      inputSchema: { targetRepo: 'string' },
      execute: async () => {
        this.recordCall('scout_issues');
        this.logger.info('Omega tool scout_issues starting');
        const { queueStats } = await this.scout.scoutAndQueue();
        this.lastStageOutputs.scout = queueStats;
        this.logger.info('Omega tool scout_issues finished', queueStats);
        return queueStats;
      }
    });

    const triageTool = tool({
      name: 'triage_issues',
      description: 'Classify queued Sonar issues as safe or needs-human.',
      inputSchema: { scouted: 'number' },
      execute: async () => {
        this.recordCall('triage_issues');
        this.logger.info('Omega tool triage_issues starting');
        if (this.hangAfterScout) {
          await new Promise(() => setInterval(() => {}, 1000));
        }
        const stats = await this.triage.triageQueue();
        this.lastStageOutputs.triage = stats;
        this.logger.info('Omega tool triage_issues finished', stats);
        return stats;
      }
    });

    const safetyTool = tool({
      name: 'enforce_safety_boundary',
      description: 'Select only explicitly safe issues for a future fixer. Never auto-fix needs-human issues.',
      inputSchema: { triaged: 'number' },
      execute: async () => {
        this.recordCall('enforce_safety_boundary');
        const selection = selectFixerCandidates(this.checkpointMgr, this.triage);
        this.lastStageOutputs.safety = selection;
        this.logger.info('Omega safety boundary applied', {
          eligible: selection.eligibleForFixer.length,
          blocked: selection.blockedFromFixer.length,
          fixerImplemented: true
        });
        return selection;
      }
    });

    const fixerTool = tool({
      name: 'fix_safe_issues',
      description: 'Invoke Tirion only for issues that remain explicitly safe after a fresh safety recheck.',
      inputSchema: { eligibleCount: 'number' },
      execute: async () => {
        this.recordCall('fix_safe_issues');
        const selection = selectFixerCandidates(this.checkpointMgr, this.triage);
        const fixes = [];
        const review = [...selection.blockedFromFixer];

        for (const candidate of selection.eligibleForFixer) {
          const persisted = this.checkpointMgr.loadCheckpoint(candidate.key);
          const outcome = await this.fixer.fixIssue(persisted);
          fixes.push(outcome);
          if (outcome.status !== 'fixed') {
            review.push({
              key: candidate.key,
              triageStatus: persisted?.triageStatus,
              reason: outcome.reason
            });
          }
        }

        const result = {
          eligibleForFixer: selection.eligibleForFixer,
          blockedFromFixer: selection.blockedFromFixer,
          fixes,
          review,
          fixerImplemented: true,
          liveFixingAuthorized: this.fixer.liveFixingAuthorized,
          sonarResolved: false
        };
        this.lastStageOutputs.fixer = result;
        this.logger.info('Omega fixer step finished', {
          attempted: fixes.length,
          fixed: fixes.filter((item) => item.status === 'fixed').length,
          review: review.length
        });
        return result;
      }
    });

    const verifyTool = tool({
      name: 'verify_and_report',
      description: 'Verify fixer outcomes against fresh SonarCloud data and write a run report. A green quality gate never marks an issue fixed by itself.',
      inputSchema: { attempted: 'number' },
      execute: async () => {
        this.recordCall('verify_and_report');
        const fixer = this.lastStageOutputs.fixer || {
          eligibleForFixer: [],
          blockedFromFixer: [],
          fixes: [],
          review: []
        };
        const submissionGate = await this.verifier.verifySubmissionGate();
        const targetGate = await this.verifier.verifyTargetGate();
        const fatalGate = [submissionGate, targetGate].find((gate) => isFatalAuthVerification(gate));
        if (fatalGate) {
          const error = new Error(fatalGate.reason || 'SonarCloud authentication failed');
          error.code = 'AUTH';
          error.status = fatalGate.status || null;
          throw error;
        }
        const issues = [];

        for (const checkpoint of this.checkpointMgr.listCheckpoints()) {
          if (!isIssueCheckpoint(checkpoint)) {
            continue;
          }
          const issueKey = checkpoint.key || checkpoint.issueId;
          const fixerOutcome = (fixer.fixes || []).find((item) => item.key === issueKey) || checkpoint.fixerOutcome || null;
          if (
            checkpoint.verificationResult &&
            checkpoint.verificationStatus &&
            checkpoint.verificationAnalysisId &&
            checkpoint.verificationAnalysisId === targetGate.analysisId &&
            checkpoint.verificationCompletedAt
          ) {
            issues.push(checkpoint.verificationResult);
            continue;
          }

          const result = await this.verifier.verifyIssue(checkpoint, fixerOutcome);
          await this.checkpointMgr.saveCheckpoint(issueKey, {
            ...checkpoint,
            verificationStatus: result.status,
            verificationReason: result.reason,
            verificationResult: result,
            verificationAnalysisId: targetGate.analysisId || null,
            verificationCompletedAt: result.checkedAt,
            sonarResolved: result.sonarResolved
          });
          issues.push(result);
          if (isFatalAuthVerification(result)) {
            const error = new Error(result.verificationError || result.reason || 'SonarCloud authentication failed');
            error.code = 'AUTH';
            error.status = result.verificationStatusCode || null;
            throw error;
          }
        }

        const verification = { submissionGate, targetGate, issues };
        this.lastStageOutputs.verification = verification;
        const report = buildRunReport({
          workflowRunId: this.currentWorkflowRunId,
          resumed: this.currentResumed,
          scout: this.lastStageOutputs.scout,
          triage: this.lastStageOutputs.triage,
          safety: this.lastStageOutputs.safety,
          fixer,
          verification,
          checkpoint: readSavedOmegaCheckpoint(this.checkpointPath)?.checkpoint || null,
          errors: []
        });
        const written = writeRunReport(report, {
          reportDir: this.reportDir,
          secrets: [this.config.SONAR_TOKEN, this.config.GEMINI_API_KEY, this.config.GOOGLE_API_KEY]
        });
        this.lastReportPaths = { jsonPath: written.jsonPath, textPath: written.textPath };

        const output = {
          ...fixer,
          verification,
          report: written.report,
          reportPaths: { jsonPath: written.jsonPath, textPath: written.textPath }
        };
        this.logger.info('Omega verification and reporting finished', {
          submissionGate: submissionGate.gateStatus,
          targetGate: targetGate.gateStatus,
          issues: issues.length,
          report: written.jsonPath
        });
        return output;
      }
    });

    return [scoutTool, triageTool, safetyTool, fixerTool, verifyTool];
  }

  createRunner(onEvent) {
    const tools = new ToolRegistry();
    for (const definition of this.createTools()) {
      tools.register(definition);
    }
    const runtime = new OmegaRuntime({
      tools,
      providers: new ProviderRegistry()
    });
    const handler = onEvent || createCheckpointEventHandler({
      checkpointPath: this.checkpointPath,
      logger: this.logger
    });
    return new AgentWorkflowRunner({
      runtime,
      onEvent: async (event) => {
        if (event.workflowRunId) {
          this.currentWorkflowRunId = event.workflowRunId;
        }
        return handler(event);
      }
    });
  }

  workflowInput() {
    return {
      targetRepo: this.config.TARGET_REPO || 'swapnachoudhary43/night-shift-ledger'
    };
  }

  async run({ resume = true } = {}) {
    const workflow = createNightShiftWorkflow();
    const runner = this.createRunner();
    const saved = resume ? readSavedOmegaCheckpoint(this.checkpointPath) : null;
    const incomplete = saved?.checkpoint && saved.checkpoint.phase !== 'finished';

    try {
      let run;
      this.currentResumed = Boolean(incomplete);
      if (incomplete) {
        const nodes = saved.checkpoint.state?.nodes || {};
        this.lastStageOutputs.scout = nodes.scout?.content || this.lastStageOutputs.scout;
        this.lastStageOutputs.triage = nodes.triage?.content || this.lastStageOutputs.triage;
        this.lastStageOutputs.safety = nodes.safety?.content || this.lastStageOutputs.safety;
        this.lastStageOutputs.fixer = nodes.fixer?.content || this.lastStageOutputs.fixer;
        this.logger.info('Omega resume event', {
          previousWorkflowRunId: saved.workflowRunId,
          phase: saved.checkpoint.phase,
          superstep: saved.checkpoint.superstep,
          completedNodeIds: saved.checkpoint.completedNodeIds,
          nextNodeIds: saved.checkpoint.nextNodeIds
        });
        run = await runner.resume(
          workflow,
          { input: saved.checkpoint.state.input },
          { checkpoint: saved.checkpoint, runId: saved.workflowRunId }
        );
      } else {
        this.logger.info('Starting Omega Scout -> Triage -> Fixer -> Verify workflow');
        run = await runner.run(workflow, { input: this.workflowInput() });
      }

      if (run.status !== 'succeeded') {
        this.logger.error('Omega workflow did not succeed', {
          workflowRunId: run.id,
          status: run.status,
          output: run.output
        });
        throw new Error(`Omega workflow ${run.status}: ${JSON.stringify(run.output)}`);
      }

      this.currentWorkflowRunId = run.id;
      if (this.lastStageOutputs.verification && this.lastReportPaths) {
        const finishedReport = buildRunReport({
          workflowRunId: run.id,
          resumed: Boolean(incomplete),
          scout: this.lastStageOutputs.scout,
          triage: this.lastStageOutputs.triage,
          safety: this.lastStageOutputs.safety,
          fixer: this.lastStageOutputs.fixer,
          verification: this.lastStageOutputs.verification,
          checkpoint: readSavedOmegaCheckpoint(this.checkpointPath),
          errors: []
        });
        const rewritten = writeRunReport(finishedReport, {
          reportDir: this.reportDir,
          jsonPath: this.lastReportPaths.jsonPath,
          textPath: this.lastReportPaths.textPath,
          secrets: [this.config.SONAR_TOKEN, this.config.GEMINI_API_KEY, this.config.GOOGLE_API_KEY]
        });
        if (run.output && typeof run.output === 'object') {
          run.output.report = rewritten.report;
          run.output.reportPaths = { jsonPath: rewritten.jsonPath, textPath: rewritten.textPath };
        }
      }
      this.logger.info('Omega workflow completed', {
        workflowRunId: run.id,
        status: run.status,
        steps: run.steps.map((step) => step.nodeId)
      });

      return {
        workflowRunId: run.id,
        status: run.status,
        resumed: Boolean(incomplete),
        output: run.output,
        steps: run.steps.map((step) => ({ nodeId: step.nodeId, status: step.status, superstep: step.superstep }))
      };
    } catch (err) {
      this.logger.error('Omega workflow execution failed', { error: err.message });
      throw err;
    }
  }
}
