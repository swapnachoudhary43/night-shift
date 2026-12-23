import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';

function runCommand(command, args, options = {}) {
  return new Promise((resolve) => {
    let child;
    try {
      const env = { ...(options.env || process.env) };
      delete env.NODE_TEST_CONTEXT;
      child = spawn(command, args, {
        cwd: options.cwd,
        env,
        windowsHide: true,
        shell: Boolean(options.shell)
      });
    } catch (err) {
      resolve({ exitCode: 1, stdout: '', stderr: err.message });
      return;
    }
    let stdout = '';
    let stderr = '';
    child.stdout?.on('data', (chunk) => {
      stdout += chunk.toString();
    });
    child.stderr?.on('data', (chunk) => {
      stderr += chunk.toString();
    });
    child.on('error', (err) => {
      resolve({ exitCode: 1, stdout, stderr: err.message });
    });
    child.on('close', (code) => {
      resolve({ exitCode: code ?? 1, stdout, stderr });
    });
  });
}

export function listWorkspaceFiles(workspaceDir) {
  const files = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === '.git' || entry.name === 'node_modules') {
        continue;
      }
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(fullPath);
      } else {
        files.push(path.relative(workspaceDir, fullPath).replaceAll('\\', '/'));
      }
    }
  };
  walk(workspaceDir);
  return files.sort((a, b) => a.localeCompare(b));
}

export function snapshotWorkspace(workspaceDir) {
  const snapshot = {};
  for (const relativePath of listWorkspaceFiles(workspaceDir)) {
    snapshot[relativePath] = fs.readFileSync(path.join(workspaceDir, relativePath), 'utf8');
  }
  return snapshot;
}

export function diffSnapshots(before, after) {
  const changedFiles = [];
  const names = new Set([...Object.keys(before), ...Object.keys(after)]);
  for (const name of [...names].sort((a, b) => a.localeCompare(b))) {
    if (before[name] !== after[name]) {
      changedFiles.push(name);
    }
  }
  return changedFiles;
}

export function issueFileFromComponent(component) {
  const value = String(component || '');
  const colon = value.indexOf(':');
  return (colon >= 0 ? value.slice(colon + 1) : value).replaceAll('\\', '/');
}

export class FixVerifier {
  constructor(options = {}) {
    this.runCommand = options.runCommand || runCommand;
    if (options.testCommand) {
      this.testCommand = options.testCommand;
      this.testArgs = options.testArgs || ['test'];
    } else if (process.env.npm_execpath) {
      this.testCommand = process.execPath;
      this.testArgs = [process.env.npm_execpath, 'test'];
    } else {
      this.testCommand = process.platform === 'win32' ? 'npm.cmd' : 'npm';
      this.testArgs = ['test'];
    }
  }

  async verify({ workspaceDir, beforeSnapshot, allowedFiles = [] }) {
    const afterSnapshot = snapshotWorkspace(workspaceDir);
    const changedFiles = diffSnapshots(beforeSnapshot, afterSnapshot);
    const unexpectedFiles = changedFiles.filter((file) => !allowedFiles.includes(file));

    let gitChangedFiles = [];
    if (fs.existsSync(path.join(workspaceDir, '.git'))) {
      const gitDiff = await this.runCommand('git', ['-C', workspaceDir, 'diff', '--name-only'], { cwd: workspaceDir });
      gitChangedFiles = gitDiff.stdout
        .split(/\r?\n/)
        .map((line) => line.trim().replaceAll('\\', '/'))
        .filter(Boolean);
    }

    const tests = await this.runCommand(this.testCommand, this.testArgs, { cwd: workspaceDir });

    const result = {
      changedFiles,
      gitChangedFiles,
      unexpectedFiles,
      testsPassed: tests.exitCode === 0,
      testExitCode: tests.exitCode,
      testStdout: tests.stdout,
      testStderr: tests.stderr,
      sonarVerified: false
    };

    if (changedFiles.length === 0) {
      return {
        ...result,
        status: 'failed',
        reason: 'Tirion exited, but the workspace diff is empty, so the issue is not treated as fixed.'
      };
    }

    if (unexpectedFiles.length > 0) {
      return {
        ...result,
        status: 'needs_human',
        reason: `Unexpected file changes outside the assigned issue file: ${unexpectedFiles.join(', ')}`
      };
    }

    if (!result.testsPassed) {
      return {
        ...result,
        status: 'failed',
        reason: 'Tirion process completed, but fixture tests failed.'
      };
    }

    return {
      ...result,
      status: 'fixed',
      reason: 'Local fixture tests passed and the diff stayed within the assigned file. SonarCloud has not rechecked this issue.'
    };
  }
}
