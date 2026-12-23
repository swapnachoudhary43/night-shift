import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { resolveSafeChildPath, resolveSafePath } from './safe-path.js';

export class CheckpointManager {
  constructor(options = {}) {
    this.stateDir = resolveSafePath(options.stateDir || 'state', { label: 'stateDir' });
    if (!fs.existsSync(this.stateDir)) {
      fs.mkdirSync(this.stateDir, { recursive: true });
    }
  }

  getCheckpointPath(issueId) {
    const safeId = String(issueId).replace(/[^a-zA-Z0-9_-]/g, '_');
    return resolveSafeChildPath(this.stateDir, `checkpoint-${safeId}.json`, {
      baseLabel: 'stateDir',
      label: 'checkpoint path'
    });
  }

  async saveCheckpoint(issueId, state) {
    const filePath = this.getCheckpointPath(issueId);
    const tempPath = resolveSafeChildPath(
      this.stateDir,
      `${path.basename(filePath)}.${Date.now()}.${crypto.randomUUID()}.tmp`,
      { baseLabel: 'stateDir', label: 'checkpoint temp path' }
    );

    const checkpointData = {
      issueId,
      updatedAt: new Date().toISOString(),
      ...state
    };

    const content = JSON.stringify(checkpointData, null, 2);

    fs.writeFileSync(tempPath, content, 'utf8');
    fs.renameSync(tempPath, filePath);
    return filePath;
  }

  loadCheckpoint(issueId) {
    const filePath = this.getCheckpointPath(issueId);
    if (!fs.existsSync(filePath)) {
      return null;
    }

    try {
      const raw = fs.readFileSync(filePath, 'utf8');
      return JSON.parse(raw);
    } catch (err) {
      throw new Error(`Failed to parse checkpoint for issue ${issueId}: ${err.message}`);
    }
  }

  listCheckpoints() {
    if (!fs.existsSync(this.stateDir)) {
      return [];
    }
    const files = fs.readdirSync(this.stateDir);
    return files
      .filter((f) => f.startsWith('checkpoint-') && f.endsWith('.json'))
      .map((f) => {
        const filePath = resolveSafeChildPath(this.stateDir, f, {
          baseLabel: 'stateDir',
          label: 'checkpoint file'
        });
        try {
          const raw = fs.readFileSync(filePath, 'utf8');
          return JSON.parse(raw);
        } catch {
          return null;
        }
      })
      .filter(Boolean);
  }
}
