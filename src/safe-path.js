import fs from 'node:fs';
import path from 'node:path';

function invalidPath(label, reason) {
  return new Error(`Invalid ${label}: ${reason}`);
}

function normalizeForCompare(value) {
  const resolved = path.resolve(value);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

export function isPathInside(baseDir, targetPath) {
  const base = normalizeForCompare(baseDir);
  const target = normalizeForCompare(targetPath);
  const prefix = base.endsWith(path.sep) ? base : `${base}${path.sep}`;
  return target === base || target.startsWith(prefix);
}

function lstatOrNull(targetPath) {
  try {
    return fs.lstatSync(targetPath);
  } catch (err) {
    if (err.code === 'ENOENT') {
      return null;
    }
    throw err;
  }
}

function realpathExistingPrefix(targetPath, label) {
  let current = path.resolve(targetPath);
  const missing = [];

  while (!lstatOrNull(current)) {
    const parent = path.dirname(current);
    if (parent === current) {
      break;
    }
    missing.unshift(path.basename(current));
    current = parent;
  }

  let realCurrent = current;
  const stat = lstatOrNull(current);
  if (stat) {
    try {
      realCurrent = fs.realpathSync(current);
    } catch (err) {
      if (stat.isSymbolicLink()) {
        throw invalidPath(label, 'dangling symlink was rejected.');
      }
      throw err;
    }
  }

  return missing.length > 0 ? path.join(realCurrent, ...missing) : realCurrent;
}

export function resolveSafePath(input, options = {}) {
  const label = options.label || 'path';
  const baseDir = options.baseDir || process.cwd();

  if (typeof input !== 'string' || input.trim() === '') {
    throw invalidPath(label, 'expected a non-empty string.');
  }
  if (input.includes('\0')) {
    throw invalidPath(label, 'null bytes are not allowed.');
  }

  const resolvedBase = realpathExistingPrefix(baseDir, label);
  const resolvedTarget = path.resolve(resolvedBase, input);

  if (!isPathInside(resolvedBase, resolvedTarget)) {
    throw invalidPath(label, 'path traversal or an unexpected absolute path was rejected.');
  }

  const realTarget = realpathExistingPrefix(resolvedTarget, label);
  if (!isPathInside(resolvedBase, realTarget)) {
    throw invalidPath(label, 'symlink escape was rejected.');
  }

  return realTarget;
}

export function resolveSafeChildPath(baseDir, childPath, options = {}) {
  const safeBase = resolveSafePath(baseDir, {
    baseDir: options.baseDir || process.cwd(),
    label: options.baseLabel || 'base directory'
  });
  return resolveSafePath(childPath, {
    baseDir: safeBase,
    label: options.label || 'path'
  });
}
