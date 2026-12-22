import fs from 'node:fs';
import path from 'node:path';
import { validateConfig } from './config.js';
import { CheckpointManager } from './checkpoint.js';

export class SonarScout {
  constructor(options = {}) {
    this.config = options.config || {};
    this.logger = options.logger || {
      info: () => {},
      warn: () => {},
      error: () => {},
      debug: () => {}
    };
    this.checkpointMgr = options.checkpointMgr || new CheckpointManager();
    this.fetchImpl = options.fetchImpl || globalThis.fetch;
    this.baseUrl = options.baseUrl || 'https://sonarcloud.io/api';
  }

  validateEnvironment() {
    validateConfig(this.config);
    if (!this.config.SONAR_TOKEN) {
      throw new Error('Missing required configuration: SONAR_TOKEN');
    }
    if (!this.config.SONAR_PROJECT_KEY) {
      throw new Error('Missing required configuration: SONAR_PROJECT_KEY');
    }
  }

  async fetchIssues() {
    this.validateEnvironment();

    const token = this.config.SONAR_TOKEN;
    const projectKey = this.config.SONAR_PROJECT_KEY;
    const pageSize = Number(this.config.SONAR_PAGE_SIZE) || 100;

    const credentials = Buffer.from(`${token}:`).toString('base64');
    const authHeader = `Basic ${credentials}`;

    let allIssues = [];
    let page = 1;
    let total = null;

    while (true) {
      const url = `${this.baseUrl}/issues/search?componentKeys=${encodeURIComponent(projectKey)}&resolved=false&p=${page}&ps=${pageSize}`;
      
      this.logger.debug('Fetching SonarCloud issues page', { page, pageSize, url });

      let response;
      try {
        response = await this.fetchImpl(url, {
          method: 'GET',
          headers: {
            'Authorization': authHeader,
            'Accept': 'application/json'
          }
        });
      } catch (err) {
        this.logger.error('Network failure while fetching SonarCloud issues', { error: err.message, page });
        throw new Error(`Network failure while connecting to SonarCloud API: ${err.message}`);
      }

      if (!response.ok) {
        let errorBody = '';
        try {
          errorBody = await response.text();
        } catch {}
        this.logger.error('SonarCloud API error response', { status: response.status, statusText: response.statusText, body: errorBody });
        throw new Error(`SonarCloud API error: HTTP ${response.status} ${response.statusText} - ${errorBody}`);
      }

      let data;
      try {
        data = await response.json();
      } catch (err) {
        this.logger.error('Invalid JSON response from SonarCloud API', { error: err.message });
        throw new Error(`Invalid JSON response from SonarCloud API: ${err.message}`);
      }

      if (!data || !Array.isArray(data.issues)) {
        this.logger.error('Invalid API response structure: missing issues array', { data });
        throw new Error('Invalid API response structure from SonarCloud: missing issues array');
      }

      const issues = data.issues;
      if (total === null) {
        total = typeof data.total === 'number' ? data.total : issues.length;
      }

      for (const issue of issues) {
        allIssues.push({
          key: issue.key,
          rule: issue.rule,
          severity: issue.severity,
          component: issue.component,
          message: issue.message,
          type: issue.type,
          status: issue.status || 'OPEN'
        });
      }

      this.logger.info(`Fetched page ${page} of SonarCloud issues`, { count: issues.length, totalFetched: allIssues.length, totalExpected: total });

      // Check pagination termination
      if (allIssues.length >= total || issues.length === 0 || (page * pageSize) >= total) {
        break;
      }

      page++;
      // safety guard against infinite loops
      if (page > 1000) {
        break;
      }
    }

    return allIssues;
  }

  async updateIssueQueue(issues) {
    const existingCheckpoints = this.checkpointMgr.listCheckpoints();
    const existingKeys = new Set(existingCheckpoints.map(cp => cp.issueId || cp.key));

    let addedCount = 0;
    let updatedCount = 0;

    for (const issue of issues) {
      const issueKey = issue.key;
      const existing = this.checkpointMgr.loadCheckpoint(issueKey);

      if (!existing) {
        await this.checkpointMgr.saveCheckpoint(issueKey, {
          key: issueKey,
          rule: issue.rule,
          severity: issue.severity,
          component: issue.component,
          message: issue.message,
          type: issue.type,
          sonarStatus: issue.status,
          triageStatus: 'pending',
          status: 'pending',
          createdAt: new Date().toISOString()
        });
        addedCount++;
      } else {
        // preserve existing queue entries (don't overwrite triageStatus if already worked on, but update sonar metadata)
        await this.checkpointMgr.saveCheckpoint(issueKey, {
          ...existing,
          rule: issue.rule,
          severity: issue.severity,
          component: issue.component,
          message: issue.message,
          type: issue.type,
          sonarStatus: issue.status,
          updatedAt: new Date().toISOString()
        });
        updatedCount++;
      }
    }

    this.logger.info('Issue queue updated', { totalScouted: issues.length, added: addedCount, updated: updatedCount });
    return { added: addedCount, updated: updatedCount, total: issues.length };
  }

  async scoutAndQueue() {
    this.logger.info('Starting SonarCloud scout run');
    const issues = await this.fetchIssues();
    const queueStats = await this.updateIssueQueue(issues);
    this.logger.info('SonarCloud scout run completed successfully', queueStats);
    return { issues, queueStats };
  }
}
