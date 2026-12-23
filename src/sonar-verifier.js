const GATE_STATUSES = new Set(['OK', 'WARN', 'ERROR', 'NONE']);
const RESOLVED_ISSUE_STATUSES = new Set(['RESOLVED', 'CLOSED', 'FIXED']);

function noopLogger() {
  return {
    info: () => {},
    warn: () => {},
    error: () => {},
    debug: () => {}
  };
}

export function normalizeGateStatus(status) {
  const value = String(status || '').toUpperCase();
  if (GATE_STATUSES.has(value)) {
    return value;
  }
  return 'UNKNOWN';
}

export function isResolvedIssue(issue) {
  if (!issue) {
    return false;
  }
  const status = String(issue.status || '').toUpperCase();
  const issueStatus = String(issue.issueStatus || '').toUpperCase();
  const resolution = String(issue.resolution || '').toUpperCase();
  return RESOLVED_ISSUE_STATUSES.has(status) || issueStatus === 'FIXED' || resolution === 'FIXED' || resolution === 'REMOVED';
}

export class SonarCloudVerifier {
  constructor(options = {}) {
    this.config = options.config || {};
    this.logger = options.logger || noopLogger();
    this.fetchImpl = options.fetchImpl || globalThis.fetch;
    this.baseUrl = options.baseUrl || 'https://sonarcloud.io/api';
    this.maxAnalysisAgeMs = options.maxAnalysisAgeMs ?? 7 * 24 * 60 * 60 * 1000;
    this.now = options.now || (() => Date.now());
  }

  targetProjectKey() {
    return this.config.SONAR_PROJECT_KEY || null;
  }

  submissionProjectKey() {
    return this.config.SONAR_SUBMISSION_PROJECT_KEY || null;
  }

  targetBranch() {
    return this.config.SONAR_TARGET_BRANCH || 'main';
  }

  submissionBranch() {
    return this.config.SONAR_SUBMISSION_BRANCH || 'main';
  }

  unavailable(reason, extra = {}) {
    return {
      available: false,
      passed: false,
      gateStatus: 'UNAVAILABLE',
      reason,
      ...extra
    };
  }

  authFailure(err, extra = {}) {
    return this.unavailable(err.message, {
      errorCode: 'AUTH',
      status: err.status || null,
      fatalAuth: true,
      ...extra
    });
  }

  authHeaders() {
    if (!this.config.SONAR_TOKEN) {
      throw new Error('Missing required configuration: SONAR_TOKEN');
    }
    const credentials = Buffer.from(`${this.config.SONAR_TOKEN}:`).toString('base64');
    return {
      Authorization: `Basic ${credentials}`,
      Accept: 'application/json'
    };
  }

  organization() {
    return this.config.SONAR_ORGANIZATION || null;
  }

  async request(pathname, params = {}) {
    const url = new URL(`${this.baseUrl}${pathname}`);
    const merged = { organization: this.organization(), ...params };
    for (const [key, value] of Object.entries(merged)) {
      if (value !== undefined && value !== null && value !== '') {
        url.searchParams.set(key, String(value));
      }
    }

    let response;
    try {
      response = await this.fetchImpl(url.toString(), {
        method: 'GET',
        headers: this.authHeaders()
      });
    } catch (err) {
      this.logger.error('SonarCloud verification network failure', { path: pathname, error: err.message });
      const error = new Error(`Network failure while connecting to SonarCloud API: ${err.message}`);
      error.code = 'NETWORK';
      throw error;
    }

    if (response.status === 401 || response.status === 403) {
      const error = new Error(`SonarCloud authentication failed: HTTP ${response.status}`);
      error.code = 'AUTH';
      error.status = response.status;
      throw error;
    }

    if (!response.ok) {
      let body = '';
      try {
        body = await response.text();
      } catch {}
      const error = new Error(`SonarCloud API error: HTTP ${response.status} ${response.statusText || ''}`.trim());
      error.code = response.status === 404 ? 'NOT_FOUND' : 'API';
      error.status = response.status;
      error.body = body;
      throw error;
    }

    try {
      return await response.json();
    } catch (err) {
      const error = new Error(`Invalid JSON response from SonarCloud API: ${err.message}`);
      error.code = 'API';
      throw error;
    }
  }

  async getLatestAnalysis(projectKey, branch) {
    const data = await this.request('/project_analyses/search', {
      project: projectKey,
      branch,
      ps: 1
    });
    if (!data || !Array.isArray(data.analyses)) {
      const error = new Error('Invalid API response structure from SonarCloud: missing analyses array');
      error.code = 'API';
      throw error;
    }
    return data.analyses[0] || null;
  }

  async getQualityGate({ projectKey, branch, analysisId }) {
    const data = await this.request('/qualitygates/project_status', {
      projectKey,
      branch,
      analysisId
    });
    if (!data || !data.projectStatus) {
      const error = new Error('Invalid API response structure from SonarCloud: missing projectStatus');
      error.code = 'API';
      throw error;
    }
    return data.projectStatus;
  }

  async getIssue(issueKey, projectKey = this.targetProjectKey()) {
    const data = await this.request('/issues/search', {
      issues: issueKey,
      componentKeys: projectKey,
      ps: 1
    });
    if (!data || !Array.isArray(data.issues)) {
      const error = new Error('Invalid API response structure from SonarCloud: missing issues array');
      error.code = 'API';
      throw error;
    }
    const match = data.issues.find((issue) => issue.key === issueKey) || null;
    if (!match) {
      return null;
    }
    if (projectKey && match.project && match.project !== projectKey) {
      return null;
    }
    return match;
  }

  async verifyProject({
    role,
    projectKey,
    branch,
    expectedProjectKey,
    expectedBranch
  }) {
    const checkedAt = new Date(this.now()).toISOString();
    if (!projectKey) {
      return this.unavailable(`${role} SonarCloud project key is not configured.`, {
        role,
        projectKey: null,
        branch,
        checkedAt
      });
    }
    if (expectedProjectKey && projectKey !== expectedProjectKey) {
      return this.unavailable(`Wrong SonarCloud project: expected ${expectedProjectKey}, got ${projectKey}.`, {
        role,
        projectKey,
        branch,
        checkedAt
      });
    }
    if (expectedBranch && branch !== expectedBranch) {
      return this.unavailable(`Wrong SonarCloud branch: expected ${expectedBranch}, got ${branch}.`, {
        role,
        projectKey,
        branch,
        checkedAt
      });
    }
    if (!this.config.SONAR_TOKEN) {
      return this.unavailable('SonarCloud authentication is not configured.', {
        role,
        projectKey,
        branch,
        checkedAt
      });
    }

    try {
      const analysis = await this.getLatestAnalysis(projectKey, branch);
      if (!analysis) {
        return {
          available: false,
          passed: false,
          gateStatus: 'NONE',
          reason: 'No SonarCloud analysis is available for this project and branch.',
          role,
          projectKey,
          branch,
          analysisId: null,
          analysisDate: null,
          conditions: [],
          checkedAt
        };
      }

      const analysisTime = Date.parse(analysis.date);
      const stale = Number.isFinite(analysisTime) && (this.now() - analysisTime) > this.maxAnalysisAgeMs;
      const projectStatus = await this.getQualityGate({
        projectKey,
        branch,
        analysisId: analysis.key
      });
      const gateStatus = normalizeGateStatus(projectStatus.status);
      const passed = gateStatus === 'OK' && !stale;

      return {
        available: true,
        passed,
        gateStatus: stale ? 'STALE' : gateStatus,
        rawGateStatus: gateStatus,
        stale,
        reason: stale
          ? 'Latest SonarCloud analysis is stale.'
          : (gateStatus === 'OK'
            ? 'Quality gate status is OK for this analysis.'
            : `Quality gate status is ${gateStatus}, which is not a pass.`),
        role,
        projectKey,
        branch,
        analysisId: analysis.key,
        analysisDate: analysis.date,
        revision: analysis.revision || null,
        conditions: Array.isArray(projectStatus.conditions) ? projectStatus.conditions : [],
        checkedAt
      };
    } catch (err) {
      if (err.code === 'AUTH' || err.status === 401 || err.status === 403) {
        return this.authFailure(err, {
          role,
          projectKey,
          branch,
          checkedAt
        });
      }
      return this.unavailable(err.message, {
        role,
        projectKey,
        branch,
        errorCode: err.code || 'API',
        status: err.status || null,
        fatalAuth: false,
        checkedAt
      });
    }
  }

  keysMustStaySeparate() {
    const targetKey = this.targetProjectKey();
    const submissionKey = this.submissionProjectKey();
    return Boolean(targetKey && submissionKey && targetKey === submissionKey);
  }

  async verifySubmissionGate() {
    if (this.keysMustStaySeparate()) {
      return this.unavailable('Target and submission SonarCloud project keys must stay separate.', {
        role: 'submission',
        projectKey: this.submissionProjectKey(),
        branch: this.submissionBranch()
      });
    }
    return this.verifyProject({
      role: 'submission',
      projectKey: this.submissionProjectKey(),
      branch: this.submissionBranch(),
      expectedProjectKey: this.submissionProjectKey(),
      expectedBranch: this.submissionBranch()
    });
  }

  async verifyTargetGate() {
    if (this.keysMustStaySeparate()) {
      return this.unavailable('Target and submission SonarCloud project keys must stay separate.', {
        role: 'target',
        projectKey: this.targetProjectKey(),
        branch: this.targetBranch()
      });
    }
    return this.verifyProject({
      role: 'target',
      projectKey: this.targetProjectKey(),
      branch: this.targetBranch(),
      expectedProjectKey: this.targetProjectKey(),
      expectedBranch: this.targetBranch()
    });
  }

  classifyIssueResult({ issue, fixerOutcome, sonarIssue, verificationAvailable }) {
    const fixerStatus = fixerOutcome?.status || issue.fixerStatus || null;
    if (issue.triageStatus === 'needs-human' || fixerStatus === 'needs_human') {
      return {
        status: 'needs_human',
        reason: issue.triageReason || fixerOutcome?.reason || 'Issue requires human review.'
      };
    }
    if (fixerStatus === 'failed' || fixerStatus === 'timed_out') {
      return {
        status: 'failed',
        reason: fixerOutcome?.reason || issue.fixerReason || 'Fix attempt failed.'
      };
    }
    if (fixerStatus === 'fixed') {
      if (!verificationAvailable || !sonarIssue) {
        return {
          status: 'fix_attempted_unverified',
          reason: 'A local fix was recorded, but fresh SonarCloud issue data is unavailable.'
        };
      }
      if (isResolvedIssue(sonarIssue)) {
        return {
          status: 'fixed_and_verified',
          reason: 'Fresh SonarCloud issue data confirms the issue is resolved.'
        };
      }
      return {
        status: 'fix_attempted_unverified',
        reason: 'Fresh SonarCloud issue data still shows the issue open. A green quality gate is not enough to mark it fixed.'
      };
    }
    return {
      status: issue.triageStatus === 'safe' ? 'fix_attempted_unverified' : 'needs_human',
      reason: fixerOutcome?.reason || 'No verified fix is available for this issue.'
    };
  }

  async verifyIssue(issue, fixerOutcome = null) {
    const issueKey = issue.key || issue.issueId;
    let sonarIssue = null;
    let verificationAvailable = false;
    let verificationError = null;

    if (this.config.SONAR_TOKEN && this.targetProjectKey()) {
      try {
        sonarIssue = await this.getIssue(issueKey, this.targetProjectKey());
        verificationAvailable = Boolean(sonarIssue);
        if (!sonarIssue) {
          verificationError = 'Fresh SonarCloud issue data was not found for the target project.';
        }
      } catch (err) {
        verificationError = err.message;
        verificationAvailable = false;
        if (err.code === 'AUTH' || err.status === 401 || err.status === 403) {
          return {
            key: issueKey,
            status: 'fix_attempted_unverified',
            reason: err.message,
            fixerStatus: fixerOutcome?.status || issue.fixerStatus || null,
            testsPassed: fixerOutcome?.verification?.testsPassed ?? null,
            changedFiles: fixerOutcome?.verification?.changedFiles || [],
            sonarIssueStatus: null,
            sonarProject: this.targetProjectKey(),
            sonarResolved: false,
            verificationAvailable: false,
            verificationError,
            verificationErrorCode: 'AUTH',
            verificationStatusCode: err.status || null,
            fatalAuth: true,
            checkedAt: new Date(this.now()).toISOString()
          };
        }
      }
    } else {
      verificationError = 'SonarCloud issue verification is unavailable.';
    }

    const classification = this.classifyIssueResult({
      issue,
      fixerOutcome,
      sonarIssue,
      verificationAvailable
    });

    return {
      key: issueKey,
      status: classification.status,
      reason: classification.reason,
      fixerStatus: fixerOutcome?.status || issue.fixerStatus || null,
      testsPassed: fixerOutcome?.verification?.testsPassed ?? null,
      changedFiles: fixerOutcome?.verification?.changedFiles || [],
      sonarIssueStatus: sonarIssue?.status || sonarIssue?.issueStatus || null,
      sonarProject: sonarIssue?.project || this.targetProjectKey(),
      sonarResolved: isResolvedIssue(sonarIssue),
      verificationAvailable,
      verificationError,
      verificationErrorCode: null,
      fatalAuth: false,
      checkedAt: new Date(this.now()).toISOString()
    };
  }
}

export function isFatalAuthVerification(result) {
  if (!result) {
    return false;
  }
  return result.fatalAuth === true
    || result.errorCode === 'AUTH'
    || result.verificationErrorCode === 'AUTH'
    || result.status === 401
    || result.status === 403
    || result.verificationStatusCode === 401
    || result.verificationStatusCode === 403;
}
