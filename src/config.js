import fs from 'node:fs';
import path from 'node:path';

export function loadEnvFile(envPath = '.env', env = process.env) {
  try {
    if (fs.existsSync(envPath)) {
      if (envPath === '.env' && typeof process.loadEnvFile === 'function') {
        process.loadEnvFile();
      } else {
        const content = fs.readFileSync(envPath, 'utf8');
        for (const line of content.split(/\r?\n/)) {
          const trimmed = line.trim();
          if (!trimmed || trimmed.startsWith('#')) continue;
          const eqIdx = trimmed.indexOf('=');
          if (eqIdx === -1) continue;
          const key = trimmed.slice(0, eqIdx).trim();
          let val = trimmed.slice(eqIdx + 1).trim();
          if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
            val = val.slice(1, -1);
          }
          if (env[key] === undefined || env[key] === '') {
            env[key] = val;
          }
        }
      }
    }
  } catch (err) {
    // ignore missing or unreadable .env file safely
  }
}

const CONFIG_SCHEMA = {
  GEMINI_API_KEY: { type: 'string', required: false },
  GOOGLE_API_KEY: { type: 'string', required: false },
  TARGET_REPO: { type: 'string', required: true, default: 'swapnachoudhary43/night-shift-ledger' },
  SONAR_TOKEN: { type: 'string', required: false },
  SONAR_ORGANIZATION: { type: 'string', required: false },
  SONAR_PROJECT_KEY: { type: 'string', required: false },
  SONAR_SUBMISSION_PROJECT_KEY: { type: 'string', required: false },
  SONAR_TARGET_BRANCH: { type: 'string', required: false, default: 'main' },
  SONAR_SUBMISSION_BRANCH: { type: 'string', required: false, default: 'main' },
  SONAR_PAGE_SIZE: { type: 'number', required: false, default: 100 },
  LOG_LEVEL: { type: 'string', required: false, default: 'info' },
  FIXER_WORKSPACE: { type: 'string', required: false },
  WATCH_DURATION_MS: { type: 'number', required: false, default: 21600000 },
  WATCH_INTERVAL_MS: { type: 'number', required: false, default: 900000 }
};

export function loadConfig(env = process.env, envPath = '.env') {
  loadEnvFile(envPath, env);
  const config = {};
  const errors = [];

  for (const [key, schema] of Object.entries(CONFIG_SCHEMA)) {
    const value = env[key] !== undefined && env[key] !== '' ? env[key] : schema.default;
    if (schema.required && (value === undefined || value === '')) {
      errors.push(`Missing required configuration: ${key}`);
    }
    config[key] = value;
  }

  if (errors.length > 0) {
    throw new Error(`Configuration validation failed:\n  - ${errors.join('\n  - ')}`);
  }

  return config;
}

export function validateConfig(config) {
  const errors = [];
  if (!config.TARGET_REPO || typeof config.TARGET_REPO !== 'string') {
    errors.push('TARGET_REPO must be a non-empty string');
  }
  if (!config.SONAR_PROJECT_KEY || typeof config.SONAR_PROJECT_KEY !== 'string') {
    errors.push('SONAR_PROJECT_KEY must be a non-empty string');
  }
  if (!config.SONAR_TOKEN || typeof config.SONAR_TOKEN !== 'string') {
    errors.push('SONAR_TOKEN must be a non-empty string');
  }
  if (errors.length > 0) {
    throw new Error(`Invalid configuration: ${errors.join(', ')}`);
  }
  return true;
}
