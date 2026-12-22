import fs from 'node:fs';
import path from 'node:path';

export class CheckpointManager {
  constructor(options = {}) {
    this.stateDir = options.stateDir || 'state';
    if (!fs.existsSync(this.stateDir)) {
      fs.mkdirSync(this.stateDir, { recursive: true });
    }
  }

  getCheckpointPath(issueId) {
    const safeId = String(issueId).replace(/[^a-zA-Z0-9_-]/g, '_');
    return path.join(this.stateDir, `checkpoint-${safeId}.json`);
  }

  async saveCheckpoint(issueId, state) {
    const filePath = this.getCheckpointPath(issueId);
    const tempPath = `${filePath}.${Date.now()}.${Math.random().toString(36).slice(2)}.tmp`;
    
    const checkpointData = {
      issueId,
      updatedAt: new Date().toISOString(),
      ...state
    };

    const content = JSON.stringify(checkpointData, null, 2);
    
    // Atomic write: write to temp file then rename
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
        const filePath = path.join(this.stateDir, f);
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
