import { realpathSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export function expandHome(value) {
  if (!value || typeof value !== 'string') return value;
  if (value === '~') return os.homedir();
  if (value.startsWith('~/') || value.startsWith('~\\')) {
    return path.join(os.homedir(), value.slice(2));
  }
  return value;
}

export function normalizeRemoteUrl(url) {
  if (!url || typeof url !== 'string') return '';
  let value = url.trim();
  if (!value) return '';
  value = value.replace(/^ssh:\/\/(?:[^@]+@)?/, '');
  value = value.replace(/^https?:\/\/(?:[^@]+@)?/, '');
  value = value.replace(/^[^@]+@([^:/]+):/, '$1/');
  value = value.replace(/\.git$/i, '');
  value = value.replace(/\/+$/, '');
  return value.toLowerCase();
}

export function safeRealpath(value) {
  const resolved = path.resolve(expandHome(value));
  try {
    return realpathSync(resolved);
  } catch {
    return resolved;
  }
}

export function toPosix(value) {
  return String(value).replace(/\\/g, '/');
}
