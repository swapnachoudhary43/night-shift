import fs from 'node:fs';
import path from 'node:path';

export class Logger {
  constructor(options = {}) {
    this.logDir = options.logDir || 'runs';
    this.consoleEnabled = options.consoleEnabled !== false;
    this.level = options.level || 'info';
    
    if (!fs.existsSync(this.logDir)) {
      fs.mkdirSync(this.logDir, { recursive: true });
    }

    const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
    this.logFilePath = path.join(this.logDir, `run-${timestamp}.jsonl`);
    this.stream = fs.createWriteStream(this.logFilePath, { flags: 'a' });
  }

  log(level, message, meta = {}) {
    const entry = {
      timestamp: new Date().toISOString(),
      level,
      message,
      ...meta
    };

    const line = JSON.stringify(entry) + '\n';
    this.stream.write(line);

    if (this.consoleEnabled) {
      const prefix = `[${entry.timestamp}] [${level.toUpperCase()}]`;
      if (Object.keys(meta).length > 0) {
        console.log(`${prefix} ${message}`, meta);
      } else {
        console.log(`${prefix} ${message}`);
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
