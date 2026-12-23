import fs from 'node:fs';
import path from 'node:path';
import { redactSecrets } from './run-report.js';

export class Logger {
  constructor(options = {}) {
    this.logDir = options.logDir || 'runs';
    this.consoleEnabled = options.consoleEnabled !== false;
    this.level = options.level || 'info';
    this.secrets = Array.isArray(options.secrets) ? options.secrets.filter(Boolean) : [];

    if (!fs.existsSync(this.logDir)) {
      fs.mkdirSync(this.logDir, { recursive: true });
    }

    const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
    this.logFilePath = path.join(this.logDir, `run-${timestamp}.jsonl`);
    this.stream = fs.createWriteStream(this.logFilePath, { flags: 'a' });
  }

  setSecrets(secrets = []) {
    this.secrets = Array.isArray(secrets) ? secrets.filter(Boolean) : [];
  }

  redact(value) {
    return redactSecrets(value, this.secrets);
  }

  log(level, message, meta = {}) {
    const safeMessage = this.redact(String(message ?? ''));
    const safeMeta = this.redact(meta && typeof meta === 'object' ? meta : {});
    const entry = {
      timestamp: new Date().toISOString(),
      level,
      message: safeMessage,
      ...safeMeta
    };

    const line = JSON.stringify(entry) + '\n';
    this.stream.write(line);

    if (this.consoleEnabled) {
      const prefix = `[${entry.timestamp}] [${level.toUpperCase()}]`;
      if (Object.keys(safeMeta).length > 0) {
        console.log(`${prefix} ${safeMessage}`, safeMeta);
      } else {
        console.log(`${prefix} ${safeMessage}`);
      }
    }
  }

  info(message, meta) {
    this.log('info', message, meta);
  }

  warn(message, meta) {
    this.log('warn', message, meta);
  }

  error(message, meta) {
    this.log('error', message, meta);
  }

  debug(message, meta) {
    this.log('debug', message, meta);
  }

  close() {
    return new Promise((resolve) => {
      this.stream.end(resolve);
    });
  }
}
