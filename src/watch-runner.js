import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { validateConfig } from './config.js';
import { CheckpointManager } from './checkpoint.js';
import { OmegaOrchestrator, readSavedOmegaCheckpoint } from './omega-orchestrator.js';
import { writeWatchReport } from './run-report.js';
import { resolveSafePath } from './safe-path.js';
import { isFatalAuthVerification } from './sonar-verifier.js';

export const DEFAULT_WATCH_DURATION_MS = 21_600_000;
export const DEFAULT_WATCH_INTERVAL_MS = 900_000;
export const MIN_LIVE_WATCH_INTERVAL_MS = 300_000;
export const DEFAULT_WATCH_SESSION_PATH = path.join('state', 'watch-session.json');
export const DEFAULT_WATCH_LOCK_PATH = path.join('state', 'watch-session.lock');
export const WATCH_RETRY_DELAYS_MS = [5_000, 15_000, 45_000];
export const WATCH_MAX_BACKOFF_MS = 120_000;
export const WATCH_MAX_ATTEMPTS = 3;

function noopLogger() {
  return {
    info: () => {},
    warn: () => {},
    error: () => {},
    debug: () => {}
  };
}

function toPositiveNumber(value, fallback) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    return fallback;
  }
  return parsed;
}

function iso(ms) {
  return new Date(ms).toISOString();
}

export function resolveWatchTiming(config = {}, options = {}) {
  const durationMs = toPositiveNumber(
    options.durationMs ?? config.WATCH_DURATION_MS,
    DEFAULT_WATCH_DURATION_MS
  );
  let intervalMs = toPositiveNumber(
    options.intervalMs ?? config.WATCH_INTERVAL_MS,
    DEFAULT_WATCH_INTERVAL_MS
  );
  const allowShortInterval = Boolean(options.allowShortInterval);
  if (!allowShortInterval && intervalMs < MIN_LIVE_WATCH_INTERVAL_MS) {
    intervalMs = MIN_LIVE_WATCH_INTERVAL_MS;
  }
  return { durationMs, intervalMs, allowShortInterval };
}

export function classifyWatchError(err) {
  const message = String(err?.message || err || '');
  const statusMatch = message.match(/HTTP\s+(\d{3})/i);
  const status = Number(err?.status || statusMatch?.[1] || 0);
  const code = err?.code;

  if (
    code === 'AUTH' ||
    status === 401 ||
    status === 403 ||
    /authentication failed/i.test(message)
  ) {
    return { fatal: true, retryable: false, kind: 'auth', message };
  }

  if (
    /Missing required configuration/i.test(message) ||
    /Invalid configuration/i.test(message) ||
    /SONAR_TOKEN must be a non-empty string/i.test(message) ||
    /SONAR_PROJECT_KEY must be a non-empty string/i.test(message)
  ) {
    return { fatal: true, retryable: false, kind: 'config', message };
  }

  if (code === 'NETWORK' || /Network failure/i.test(message)) {
    return { fatal: false, retryable: true, kind: 'network', message };
  }

  if (status === 429 || /HTTP\s+429/i.test(message)) {
    return { fatal: false, retryable: true, kind: 'rate_limit', message };
  }

  if ((status >= 500 && status <= 599) || /HTTP\s+5\d\d/i.test(message)) {
    return { fatal: false, retryable: true, kind: 'server', message };
  }

  if (
    /Invalid JSON/i.test(message) ||
    /Invalid API response/i.test(message) ||
    /missing issues array/i.test(message)
  ) {
    return { fatal: false, retryable: true, kind: 'api_data', message };
  }

  return { fatal: false, retryable: true, kind: 'api_data', message };
}

export function isProcessAlive(pid) {
  const numericPid = Number(pid);
  if (!Number.isInteger(numericPid) || numericPid <= 0) {
    return false;
  }
  try {
    process.kill(numericPid, 0);
    return true;
  } catch (err) {
    return err.code === 'EPERM';
  }
}

export function parseWatchLock(raw) {
  if (typeof raw !== 'string' || raw.trim() === '') {
    return { readable: false, pid: null, ownerToken: null, reason: 'empty or truncated lock' };
  }
  try {
    const data = JSON.parse(raw);
    const pid = Number(data?.pid);
    if (!data || typeof data !== 'object' || !Number.isInteger(pid) || pid <= 0) {
      return { readable: false, pid: null, ownerToken: data?.ownerToken || null, reason: 'malformed lock' };
    }
    return {
      readable: true,
      pid,
      ownerToken: typeof data.ownerToken === 'string' ? data.ownerToken : null,
      createdAt: data.createdAt || null,
      data
    };
  } catch {
    return { readable: false, pid: null, ownerToken: null, reason: 'unreadable lock' };
  }
}

function atomicWriteJson(filePath, value, label) {
  const safePath = resolveSafePath(filePath, { label });
  const dir = resolveSafePath(path.dirname(safePath), { label: `${label} directory` });
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
  const tempPath = resolveSafePath(
    `${safePath}.${Date.now()}.${crypto.randomUUID()}.tmp`,
    { label: `${label} temp path` }
  );
  fs.writeFileSync(tempPath, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
  fs.renameSync(tempPath, safePath);
  return safePath;
}

function readJsonIfExists(filePath, label) {
  const safePath = resolveSafePath(filePath, { label });
  if (!fs.existsSync(safePath)) {
    return null;
  }
  return JSON.parse(fs.readFileSync(safePath, 'utf8'));
}

export function readWatchSession(sessionPath = DEFAULT_WATCH_SESSION_PATH) {
  return readJsonIfExists(sessionPath, 'watch session path');
}

function emptySession(fields) {
  return {
    startedAt: null,
    plannedEndAt: null,
    endedAt: null,
    durationMs: fields.durationMs,
    intervalMs: fields.intervalMs,
    cycleCount: 0,
    successfulCycles: 0,
    failedCycles: 0,
    consecutiveFailures: 0,
    lastCycleStartedAt: null,
    lastCycleEndedAt: null,
    lastCycleStatus: null,
    lastError: null,
    status: 'running',
    pid: fields.pid,
    workflowRunIds: [],
    cycles: [],
    lastQualityGate: null,
    liveFixingAuthorized: false
  };
}

function gateSnapshot(gate = {}) {
  return {
    available: gate.available === true,
    gateStatus: gate.gateStatus || 'UNAVAILABLE',
    passed: gate.passed === true,
    errorCode: gate.errorCode || null,
    fatalAuth: gate.fatalAuth === true
  };
}

export function buildCycleVerification(summary = {}) {
  const report = summary?.output?.report || {};
  const verification = summary?.output?.verification || {};
  const submission = gateSnapshot(report.sonar?.submission || verification.submissionGate || {});
  const target = gateSnapshot(report.sonar?.target || verification.targetGate || {});
  return {
    omegaStatus: summary?.status || 'unknown',
    verificationAvailable: submission.available && target.available,
    submissionAvailable: submission.available,
    targetAvailable: target.available,
    submissionGate: submission.gateStatus,
    submissionPassed: submission.passed,
    targetGate: target.gateStatus,
    targetPassed: target.passed,
    submission,
    target
  };
}

export class WatchRunner {
  constructor(options = {}) {
    this.config = options.config || {};
    this.logger = options.logger || noopLogger();
    this.checkpointMgr = options.checkpointMgr || new CheckpointManager({
      stateDir: options.stateDir || 'state'
    });
    this.now = options.now || (() => Date.now());
    this.sleepImpl = options.sleepImpl || ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    this.handleSignals = options.handleSignals !== false;
    this.allowShortInterval = Boolean(options.allowShortInterval);
    this.sessionPath = resolveSafePath(options.sessionPath || DEFAULT_WATCH_SESSION_PATH, {
      label: 'watch session path'
    });
    this.lockPath = resolveSafePath(options.lockPath || DEFAULT_WATCH_LOCK_PATH, {
      label: 'watch lock path'
    });
    this.reportDir = resolveSafePath(options.reportDir || 'runs', { label: 'reportDir' });
    this.omegaCheckpointPath = options.omegaCheckpointPath;
    this.retryDelaysMs = options.retryDelaysMs || WATCH_RETRY_DELAYS_MS;
    this.maxAttempts = options.maxAttempts || WATCH_MAX_ATTEMPTS;
    this.liveFixingAuthorized = false;
    this.fetchImpl = options.fetchImpl;
    this.timing = resolveWatchTiming(this.config, {
      durationMs: options.durationMs,
      intervalMs: options.intervalMs,
      allowShortInterval: this.allowShortInterval
    });
    this.orchestrator = options.orchestrator || new OmegaOrchestrator({
      config: this.config,
      logger: this.logger,
      checkpointMgr: this.checkpointMgr,
      checkpointPath: this.omegaCheckpointPath,
      workspaceDir: this.config.FIXER_WORKSPACE || null,
      liveFixingAuthorized: false,
      reportDir: this.reportDir,
      fetchImpl: this.fetchImpl
    });
    if (this.orchestrator.fixer) {
      this.orchestrator.fixer.liveFixingAuthorized = false;
    }
    this.orchestrator.liveFixingAuthorized = false;
    if (typeof this.logger.setSecrets === 'function') {
      this.logger.setSecrets(this.secrets());
    }
    this.session = null;
    this.lockHeld = false;
    this.lockOwnerToken = null;
    this.shuttingDown = false;
    this.signalHandlers = [];
    this.sleepLog = [];
  }

  persistSession() {
    atomicWriteJson(this.sessionPath, this.session, 'watch session path');
  }

  validatedLockPath() {
    return resolveSafePath(this.lockPath, { label: 'watch lock path' });
  }

  validatedLockDir() {
    return resolveSafePath(path.dirname(this.validatedLockPath()), { label: 'watch lock directory' });
  }

  readLockFile() {
    const safePath = this.validatedLockPath();
    if (!fs.existsSync(safePath)) {
      return { exists: false, raw: null, parsed: null };
    }
    let raw = '';
    try {
      raw = fs.readFileSync(safePath, 'utf8');
    } catch {
      return {
        exists: true,
        raw: null,
        parsed: { readable: false, pid: null, ownerToken: null, reason: 'unreadable lock' }
      };
    }
    return { exists: true, raw, parsed: parseWatchLock(raw) };
  }

  occupiedLockError(detail) {
    return new Error(`Watch lock is occupied${detail ? `: ${detail}` : ''}.`);
  }

  writeLockExclusive() {
    const ownerToken = `${process.pid}.${Date.now()}.${crypto.randomUUID()}`;
    const payload = `${JSON.stringify({
      pid: process.pid,
      ownerToken,
      createdAt: iso(this.now())
    }, null, 2)}\n`;
    const safeLockPath = this.validatedLockPath();
    const fd = fs.openSync(safeLockPath, 'wx');
    try {
      fs.writeFileSync(fd, payload, 'utf8');
    } finally {
      fs.closeSync(fd);
    }
    this.lockHeld = true;
    this.lockOwnerToken = ownerToken;
  }

  recoverStaleLock(observedPid) {
    const safeLockPath = this.validatedLockPath();
    const claimPath = resolveSafePath(
      `${safeLockPath}.stale.${process.pid}.${crypto.randomUUID()}`,
      { label: 'watch stale lock claim path' }
    );
    try {
      fs.renameSync(safeLockPath, claimPath);
    } catch (err) {
      if (err.code === 'ENOENT') {
        return false;
      }
      throw err;
    }

    let claimed;
    try {
      claimed = parseWatchLock(fs.readFileSync(claimPath, 'utf8'));
    } catch {
      claimed = { readable: false, pid: null };
    }

    if (!claimed.readable || claimed.pid !== observedPid || isProcessAlive(claimed.pid)) {
      try {
        const restoreLockPath = this.validatedLockPath();
        if (!fs.existsSync(restoreLockPath)) {
          fs.renameSync(claimPath, restoreLockPath);
        }
      } catch (restoreErr) {
        this.logger.error('Failed to restore claimed watch lock after unproven stale-lock recovery', {
          claimPath,
          error: restoreErr.message
        });
        throw this.occupiedLockError(
          `stale-lock restore failed: ${restoreErr.message}`
        );
      }
      throw this.occupiedLockError('stale-lock ownership could not be confirmed');
    }

    try {
      this.writeLockExclusive();
    } catch (err) {
      try {
        fs.unlinkSync(claimPath);
      } catch {}
      throw err;
    }

    try {
      fs.unlinkSync(claimPath);
    } catch {}
    this.logger.warn('Recovered stale watch lock', { pid: observedPid });
    return true;
  }

  acquireLock() {
    const dir = this.validatedLockDir();
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }

    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        this.writeLockExclusive();
        return;
      } catch (err) {
        if (err.code !== 'EEXIST') {
          throw err;
        }
      }

      const existing = this.readLockFile();
      if (!existing.exists) {
        continue;
      }
      if (!existing.parsed?.readable) {
        throw this.occupiedLockError(existing.parsed?.reason || 'unreadable lock');
      }

      const ownerPid = existing.parsed.pid;
      if (isProcessAlive(ownerPid)) {
        if (ownerPid === process.pid && existing.parsed.ownerToken && existing.parsed.ownerToken === this.lockOwnerToken) {
          this.lockHeld = true;
          return;
        }
        throw new Error(`Another watch process is already running (pid ${ownerPid}).`);
      }

      if (this.recoverStaleLock(ownerPid)) {
        return;
      }
    }

    throw this.occupiedLockError('exclusive lock could not be acquired');
  }

  releaseLock() {
    if (!this.lockHeld) {
      return;
    }
    try {
      const existing = this.readLockFile();
      const owned = existing.parsed?.readable
        && existing.parsed.pid === process.pid
        && Boolean(this.lockOwnerToken)
        && existing.parsed.ownerToken === this.lockOwnerToken;
      const safeLockPath = this.validatedLockPath();
      if (owned && fs.existsSync(safeLockPath)) {
        fs.unlinkSync(safeLockPath);
      }
    } catch (err) {
      this.logger.error('Failed to release watch lock', { error: err.message });
    } finally {
      this.lockHeld = false;
      this.lockOwnerToken = null;
    }
  }

  requestShutdown(signal = 'shutdown') {
    if (this.shuttingDown) {
      return;
    }
    this.shuttingDown = true;
    this.logger.info('Watch shutdown requested', { signal });
  }

  installSignalHandlers() {
    if (!this.handleSignals) {
      return;
    }
    for (const signal of ['SIGINT', 'SIGTERM']) {
      const handler = () => this.requestShutdown(signal);
      process.on(signal, handler);
      this.signalHandlers.push({ signal, handler });
    }
  }

  removeSignalHandlers() {
    for (const { signal, handler } of this.signalHandlers) {
      process.off(signal, handler);
    }
    this.signalHandlers = [];
  }

  secrets() {
    return [this.config.SONAR_TOKEN, this.config.GEMINI_API_KEY, this.config.GOOGLE_API_KEY];
  }

  writeFinalReport() {
    const report = {
      generatedAt: iso(this.now()),
      startedAt: this.session.startedAt,
      plannedEndAt: this.session.plannedEndAt,
      endedAt: this.session.endedAt,
      durationMs: this.session.durationMs,
      intervalMs: this.session.intervalMs,
      cycleCount: this.session.cycleCount,
      successfulCycles: this.session.successfulCycles,
      failedCycles: this.session.failedCycles,
      consecutiveFailures: this.session.consecutiveFailures,
      lastCycleStartedAt: this.session.lastCycleStartedAt,
      lastCycleEndedAt: this.session.lastCycleEndedAt,
      lastCycleStatus: this.session.lastCycleStatus,
      lastError: this.session.lastError,
      status: this.session.status,
      pid: this.session.pid,
      workflowRunIds: this.session.workflowRunIds,
      cycles: this.session.cycles,
      lastQualityGate: this.session.lastQualityGate,
      liveFixingAuthorized: false,
      sessionCompleted: this.session.status === 'completed',
      allCyclesSucceeded: this.session.cycleCount > 0
        && this.session.failedCycles === 0
        && this.session.successfulCycles === this.session.cycleCount,
      errors: this.session.cycles
        .filter((cycle) => cycle.status !== 'succeeded')
        .map((cycle) => cycle.error)
        .filter(Boolean)
    };
    const written = writeWatchReport(report, {
      reportDir: this.reportDir,
      secrets: this.secrets()
    });
    this.lastReportPaths = { jsonPath: written.jsonPath, textPath: written.textPath };
    this.logger.info('Watch report written', {
      jsonPath: written.jsonPath,
      textPath: written.textPath,
      status: this.session.status
    });
    return written;
  }

  validateFatalConfig() {
    try {
      validateConfig(this.config);
    } catch (err) {
      const classified = classifyWatchError(err);
      classified.fatal = true;
      classified.kind = 'config';
      throw Object.assign(err, { watchClassification: classified });
    }
  }

  createNewSession() {
    const startedAtMs = this.now();
    this.session = emptySession({
      durationMs: this.timing.durationMs,
      intervalMs: this.timing.intervalMs,
      pid: process.pid
    });
    this.session.startedAt = iso(startedAtMs);
    this.session.plannedEndAt = iso(startedAtMs + this.timing.durationMs);
    this.session.status = 'running';
    this.persistSession();
  }

  recoverSession() {
    const saved = readWatchSession(this.sessionPath);
    if (!saved) {
      this.createNewSession();
      return 'started';
    }

    const plannedEndMs = Date.parse(saved.plannedEndAt);
    const now = this.now();
    const unfinished = saved.status === 'running' || saved.status === 'interrupted';

    if (saved.status === 'running' && Number.isFinite(plannedEndMs) && now >= plannedEndMs) {
      this.session = {
        ...saved,
        status: 'interrupted',
        endedAt: iso(now),
        pid: process.pid,
        lastError: saved.lastError || 'Watch session ended without a persisted completed status.',
        liveFixingAuthorized: false
      };
      this.persistSession();
      this.logger.warn('Expired running watch session marked interrupted', {
        startedAt: saved.startedAt,
        plannedEndAt: saved.plannedEndAt,
        cycleCount: saved.cycleCount
      });
      return 'expired';
    }

    if (unfinished && Number.isFinite(plannedEndMs) && now < plannedEndMs) {
      this.session = {
        ...emptySession({
          durationMs: saved.durationMs || this.timing.durationMs,
          intervalMs: saved.intervalMs || this.timing.intervalMs,
          pid: process.pid
        }),
        ...saved,
        status: 'running',
        endedAt: null,
        pid: process.pid,
        liveFixingAuthorized: false,
        workflowRunIds: Array.isArray(saved.workflowRunIds) ? saved.workflowRunIds : [],
        cycles: Array.isArray(saved.cycles) ? saved.cycles : []
      };
      this.persistSession();
      this.logger.info('Resuming watch session', {
        startedAt: this.session.startedAt,
        plannedEndAt: this.session.plannedEndAt,
        cycleCount: this.session.cycleCount,
        remainingMs: plannedEndMs - now
      });
      return 'resumed';
    }

    this.createNewSession();
    return 'started';
  }

  savedOmegaCheckpoint() {
    const checkpointPath = this.omegaCheckpointPath || this.orchestrator.checkpointPath;
    if (!checkpointPath) {
      return null;
    }
    try {
      return readSavedOmegaCheckpoint(checkpointPath);
    } catch {
      return null;
    }
  }

  omegaUnfinished() {
    const saved = this.savedOmegaCheckpoint();
    return Boolean(saved?.checkpoint && saved.checkpoint.phase !== 'finished');
  }

  omegaFinished() {
    const saved = this.savedOmegaCheckpoint();
    return Boolean(saved?.checkpoint && saved.checkpoint.phase === 'finished');
  }

  finishedOmegaBelongsToOpenCycle() {
    const saved = this.savedOmegaCheckpoint();
    if (!saved?.checkpoint || saved.checkpoint.phase !== 'finished') {
      return false;
    }
    const runId = saved.workflowRunId || null;
    const recorded = Array.isArray(this.session?.workflowRunIds) ? this.session.workflowRunIds : [];
    if (runId && recorded.includes(runId)) {
      return false;
    }
    if (
      runId &&
      this.session?.openCyclePreviousWorkflowRunId &&
      runId === this.session.openCyclePreviousWorkflowRunId
    ) {
      return false;
    }
    return true;
  }

  recoverFinishedOmegaSummary() {
    const saved = this.savedOmegaCheckpoint();
    if (!saved?.checkpoint || saved.checkpoint.phase !== 'finished') {
      return null;
    }
    if (!this.finishedOmegaBelongsToOpenCycle()) {
      return null;
    }
    const nodes = saved.checkpoint.state?.nodes || {};
    const verifyContent = nodes.verify?.content || {};
    return {
      workflowRunId: saved.workflowRunId || null,
      status: 'succeeded',
      resumed: true,
      recovered: true,
      output: {
        ...verifyContent,
        report: verifyContent.report || null,
        verification: verifyContent.verification || this.orchestrator.lastStageOutputs?.verification || null,
        scout: nodes.scout?.content || verifyContent.report?.scout || null
      }
    };
  }

  retryDelay(attemptIndex) {
    const configured = this.retryDelaysMs[attemptIndex] ?? WATCH_MAX_BACKOFF_MS;
    return Math.min(configured, WATCH_MAX_BACKOFF_MS);
  }

  deadlineReached() {
    return Boolean(this.session?.plannedEndAt) && this.now() >= this.plannedEndMs();
  }

  async sleep(ms, reason) {
    if (ms <= 0) {
      return;
    }
    this.sleepLog.push({ ms, reason, at: iso(this.now()) });
    const slice = this.allowShortInterval ? ms : Math.min(ms, 1000);
    let remaining = ms;
    while (remaining > 0 && !this.shuttingDown && !this.deadlineReached()) {
      const untilDeadline = this.session?.plannedEndAt
        ? Math.max(0, this.plannedEndMs() - this.now())
        : remaining;
      if (untilDeadline <= 0) {
        break;
      }
      const wait = Math.min(slice, remaining, untilDeadline);
      await this.sleepImpl(wait);
      remaining -= wait;
    }
  }

  recordCycle(cycle) {
    this.session.cycles = [...(this.session.cycles || []), cycle];
    this.session.lastCycleStartedAt = cycle.startedAt;
    this.session.lastCycleEndedAt = cycle.endedAt;
    this.session.lastCycleStatus = cycle.status;
    this.session.lastError = cycle.error || null;
    if (cycle.workflowRunId && !this.session.workflowRunIds.includes(cycle.workflowRunId)) {
      this.session.workflowRunIds.push(cycle.workflowRunId);
    }
    if (cycle.qualityGate) {
      this.session.lastQualityGate = cycle.qualityGate;
    }
  }

  extractCycleSnapshot(summary) {
    const report = summary?.output?.report || {};
    const scout = report.scout || summary?.output?.scout || this.orchestrator.lastStageOutputs?.scout || null;
    const verification = buildCycleVerification(summary);
    const qualityGate = {
      submission: verification.submissionGate,
      submissionPassed: verification.submissionPassed,
      target: verification.targetGate,
      targetPassed: verification.targetPassed,
      verificationAvailable: verification.verificationAvailable,
      omegaStatus: verification.omegaStatus
    };
    return { scout, qualityGate, verification, report };
  }

  assertNoFatalAuth(summary) {
    const verification = summary?.output?.verification || {};
    const report = summary?.output?.report || {};
    const candidates = [
      verification.submissionGate,
      verification.targetGate,
      report.sonar?.submission,
      report.sonar?.target,
      ...(verification.issues || []),
      ...(report.issues || [])
    ];
    const fatal = candidates.find((item) => isFatalAuthVerification(item));
    if (fatal) {
      const error = new Error(fatal.reason || fatal.verificationError || 'SonarCloud authentication failed');
      error.code = 'AUTH';
      error.status = fatal.status || fatal.verificationStatusCode || null;
      throw error;
    }
  }

  async executeOmegaCycle() {
    if (this.orchestrator.fixer) {
      this.orchestrator.fixer.liveFixingAuthorized = false;
    }
    this.orchestrator.liveFixingAuthorized = false;
    const unfinished = this.omegaUnfinished();
    if (unfinished) {
      this.logger.info('Resuming unfinished Omega workflow before starting a new watch cycle');
    }
    const summary = await this.orchestrator.run({ resume: true });
    if (!summary || summary.status !== 'succeeded') {
      throw new Error(`Omega workflow did not complete: ${summary?.status || 'unknown'}`);
    }
    this.assertNoFatalAuth(summary);
    return summary;
  }

  finishCycleRecord({
    cycleNumber,
    startedAt,
    status,
    attempts,
    summary = null,
    error = null,
    kind = null,
    resumed = false
  }) {
    const snapshot = summary ? this.extractCycleSnapshot(summary) : {
      scout: null,
      qualityGate: null,
      verification: {
        omegaStatus: status === 'succeeded' ? 'succeeded' : 'failed',
        verificationAvailable: false,
        submissionGate: 'UNAVAILABLE',
        submissionPassed: false,
        targetGate: 'UNAVAILABLE',
        targetPassed: false
      }
    };
    const endedAt = iso(this.now());
    this.recordCycle({
      cycle: cycleNumber,
      startedAt,
      endedAt,
      status,
      attempts,
      resumed: Boolean(resumed || summary?.resumed),
      recovered: Boolean(summary?.recovered),
      workflowRunId: summary?.workflowRunId || null,
      scout: snapshot.scout,
      qualityGate: snapshot.qualityGate,
      omegaStatus: snapshot.verification.omegaStatus,
      verificationAvailable: snapshot.verification.verificationAvailable === true,
      submissionGate: snapshot.verification.submissionGate,
      submissionPassed: snapshot.verification.submissionPassed === true,
      targetGate: snapshot.verification.targetGate,
      targetPassed: snapshot.verification.targetPassed === true,
      error,
      kind
    });
    this.persistSession();
    return snapshot;
  }

  async runCycle() {
    const resumeOpenCycle = this.session.lastCycleStatus === 'running';
    if (!resumeOpenCycle) {
      this.session.cycleCount += 1;
    }
    const cycleNumber = this.session.cycleCount;
    const startedAt = resumeOpenCycle && this.session.lastCycleStartedAt
      ? this.session.lastCycleStartedAt
      : iso(this.now());
    this.session.lastCycleStartedAt = startedAt;
    this.session.lastCycleStatus = 'running';
    if (!resumeOpenCycle) {
      const savedOmega = this.savedOmegaCheckpoint();
      this.session.openCyclePreviousWorkflowRunId = savedOmega?.workflowRunId
        || (this.session.workflowRunIds || []).at(-1)
        || null;
    }
    this.persistSession();
    this.logger.info('Watch cycle starting', {
      cycle: cycleNumber,
      resumeOpenCycle,
      liveFixingAuthorized: false
    });

    if (resumeOpenCycle && this.finishedOmegaBelongsToOpenCycle()) {
      const recovered = this.recoverFinishedOmegaSummary();
      if (recovered) {
        this.session.successfulCycles += 1;
        this.session.consecutiveFailures = 0;
        const snapshot = this.finishCycleRecord({
          cycleNumber,
          startedAt,
          status: 'succeeded',
          attempts: 0,
          summary: recovered,
          resumed: true
        });
        this.logger.info('Recovered completed Omega workflow without starting a new cycle fetch', {
          cycle: cycleNumber,
          workflowRunId: recovered.workflowRunId,
          scout: snapshot.scout
        });
        return { status: 'succeeded', summary: recovered };
      }
    }

    let lastClassification = null;
    let attemptsUsed = 0;
    for (let attempt = 1; attempt <= this.maxAttempts; attempt += 1) {
      if (this.shuttingDown) {
        this.finishCycleRecord({
          cycleNumber,
          startedAt,
          status: 'interrupted',
          attempts: attemptsUsed,
          error: 'Watch cycle interrupted by shutdown before the next Omega attempt.',
          kind: 'shutdown'
        });
        this.logger.info('Watch cycle interrupted by shutdown', { cycle: cycleNumber, attempts: attemptsUsed });
        return { status: 'interrupted' };
      }
      if (this.deadlineReached()) {
        this.session.failedCycles += 1;
        this.session.consecutiveFailures += 1;
        this.finishCycleRecord({
          cycleNumber,
          startedAt,
          status: 'failed',
          attempts: attemptsUsed,
          error: 'Watch cycle stopped because the session deadline was reached before the next retry.',
          kind: 'deadline'
        });
        this.logger.warn('Watch cycle stopped at session deadline', { cycle: cycleNumber, attempts: attemptsUsed });
        return { status: 'failed' };
      }

      attemptsUsed = attempt;
      try {
        const summary = await this.executeOmegaCycle();
        this.session.successfulCycles += 1;
        this.session.consecutiveFailures = 0;
        const snapshot = this.finishCycleRecord({
          cycleNumber,
          startedAt,
          status: 'succeeded',
          attempts: attempt,
          summary,
          resumed: Boolean(summary.resumed)
        });
        this.logger.info('Watch cycle finished', {
          cycle: cycleNumber,
          workflowRunId: summary.workflowRunId,
          resumed: Boolean(summary.resumed),
          scout: snapshot.scout,
          status: 'succeeded',
          verificationAvailable: snapshot.verification.verificationAvailable,
          submissionPassed: snapshot.verification.submissionPassed,
          targetPassed: snapshot.verification.targetPassed
        });
        if (snapshot.scout) {
          this.logger.info('Watch Scout results', snapshot.scout);
        }
        return { status: 'succeeded', summary };
      } catch (err) {
        const classified = classifyWatchError(err);
        lastClassification = classified;
        this.logger.error('Watch cycle attempt failed', {
          cycle: cycleNumber,
          attempt,
          kind: classified.kind,
          fatal: classified.fatal,
          error: classified.message
        });

        if (classified.fatal) {
          this.session.failedCycles += 1;
          this.session.consecutiveFailures += 1;
          this.finishCycleRecord({
            cycleNumber,
            startedAt,
            status: 'failed',
            attempts: attempt,
            error: classified.message,
            kind: classified.kind
          });
          this.session.status = 'failed';
          this.session.lastError = classified.message;
          this.persistSession();
          this.logger.error('Fatal watch failure', { kind: classified.kind, error: classified.message });
          const fatal = new Error(classified.message);
          fatal.watchFatal = true;
          fatal.watchClassification = classified;
          throw fatal;
        }

        if (attempt < this.maxAttempts) {
          if (this.shuttingDown) {
            this.finishCycleRecord({
              cycleNumber,
              startedAt,
              status: 'interrupted',
              attempts: attempt,
              error: classified.message,
              kind: 'shutdown'
            });
            this.logger.info('Watch cycle interrupted by shutdown before retry', {
              cycle: cycleNumber,
              attempt
            });
            return { status: 'interrupted' };
          }
          if (this.deadlineReached()) {
            this.session.failedCycles += 1;
            this.session.consecutiveFailures += 1;
            this.finishCycleRecord({
              cycleNumber,
              startedAt,
              status: 'failed',
              attempts: attempt,
              error: classified.message,
              kind: 'deadline'
            });
            this.logger.warn('Watch cycle retry skipped because the session deadline was reached', {
              cycle: cycleNumber,
              attempt
            });
            return { status: 'failed' };
          }

          const delay = this.retryDelay(attempt - 1);
          const remaining = Math.max(0, this.plannedEndMs() - this.now());
          if (remaining <= 0) {
            this.session.failedCycles += 1;
            this.session.consecutiveFailures += 1;
            this.finishCycleRecord({
              cycleNumber,
              startedAt,
              status: 'failed',
              attempts: attempt,
              error: classified.message,
              kind: 'deadline'
            });
            return { status: 'failed' };
          }
          const boundedDelay = Math.min(delay, remaining);
          this.logger.warn('Retrying watch cycle after transient failure', {
            cycle: cycleNumber,
            attempt,
            nextAttempt: attempt + 1,
            backoffMs: boundedDelay,
            kind: classified.kind
          });
          await this.sleep(boundedDelay, 'retry-backoff');
        }
      }
    }

    if (this.shuttingDown) {
      this.finishCycleRecord({
        cycleNumber,
        startedAt,
        status: 'interrupted',
        attempts: attemptsUsed,
        error: lastClassification?.message || 'Watch cycle interrupted by shutdown.',
        kind: 'shutdown'
      });
      return { status: 'interrupted' };
    }

    this.session.failedCycles += 1;
    this.session.consecutiveFailures += 1;
    this.finishCycleRecord({
      cycleNumber,
      startedAt,
      status: 'failed',
      attempts: this.maxAttempts,
      error: lastClassification?.message || 'Watch cycle failed after retries.',
      kind: lastClassification?.kind || 'api_data'
    });
    this.logger.error('Watch cycle failed after exhausted retries', {
      cycle: cycleNumber,
      error: this.session.lastError,
      kind: lastClassification?.kind || 'api_data'
    });
    return { status: 'failed' };
  }

  plannedEndMs() {
    return Date.parse(this.session.plannedEndAt);
  }

  async waitForNextCycle() {
    const now = this.now();
    const plannedEnd = this.plannedEndMs();
    if (now >= plannedEnd || this.shuttingDown) {
      return;
    }
    const lastEnded = this.session.lastCycleEndedAt ? Date.parse(this.session.lastCycleEndedAt) : now;
    const nextCycleAt = lastEnded + this.session.intervalMs;
    const wakeAt = Math.min(nextCycleAt, plannedEnd);
    const waitMs = Math.max(0, wakeAt - now);
    if (waitMs > 0) {
      this.logger.info('Watch waiting for next cycle', {
        waitMs,
        nextCycleAt: iso(nextCycleAt),
        plannedEndAt: this.session.plannedEndAt
      });
      await this.sleep(waitMs, 'poll-interval');
    }
  }

  finalizeStatus() {
    const now = this.now();
    this.session.endedAt = iso(now);
    this.session.pid = process.pid;
    if (this.session.status === 'failed') {
      return;
    }
    if (this.shuttingDown || now < this.plannedEndMs()) {
      this.session.status = 'interrupted';
      this.logger.info('Watch session interrupted', {
        endedAt: this.session.endedAt,
        cycleCount: this.session.cycleCount
      });
      return;
    }
    this.session.status = 'completed';
    this.logger.info('Watch session completed', {
      endedAt: this.session.endedAt,
      cycleCount: this.session.cycleCount,
      successfulCycles: this.session.successfulCycles,
      failedCycles: this.session.failedCycles
    });
  }

  async run() {
    this.installSignalHandlers();
    let recovery = 'started';
    try {
      this.acquireLock();
      this.validateFatalConfig();
      recovery = this.recoverSession();
      if (recovery === 'expired') {
        this.writeFinalReport();
        return this.session;
      }

      this.logger.info('Watch session starting', {
        startedAt: this.session.startedAt,
        plannedEndAt: this.session.plannedEndAt,
        durationMs: this.session.durationMs,
        intervalMs: this.session.intervalMs,
        recovery,
        liveFixingAuthorized: false
      });

      if (
        recovery === 'resumed' &&
        this.session.lastCycleStatus &&
        this.session.lastCycleStatus !== 'running' &&
        this.session.lastCycleEndedAt
      ) {
        await this.waitForNextCycle();
      }

      while (!this.shuttingDown && this.now() < this.plannedEndMs()) {
        await this.runCycle();
        if (this.session.status === 'failed') {
          break;
        }
        if (this.shuttingDown || this.now() >= this.plannedEndMs()) {
          break;
        }
        await this.waitForNextCycle();
      }

      this.finalizeStatus();
      this.persistSession();
      this.writeFinalReport();
      this.logger.info('Watch shutdown complete', { status: this.session.status });
      return this.session;
    } catch (err) {
      if (this.session && this.session.status !== 'failed' && this.session.status !== 'interrupted') {
        this.session.status = err.watchFatal ? 'failed' : 'interrupted';
        this.session.endedAt = iso(this.now());
        this.session.lastError = err.message;
        this.persistSession();
      }
      if (this.session) {
        try {
          this.writeFinalReport();
        } catch (reportErr) {
          this.logger.error('Failed to write watch report', { error: reportErr.message });
        }
      }
      this.logger.error('Watch session failed', { error: err.message });
      throw err;
    } finally {
      this.releaseLock();
      this.removeSignalHandlers();
    }
  }
}
