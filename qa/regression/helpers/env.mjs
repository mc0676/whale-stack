import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

/**
 * Create a temporary directory and remove it when the test finishes.
 */
export function withTempDir(t, prefix = 'whale-reg-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/**
 * Temporarily override process.env keys and restore them after the test.
 */
export function withEnv(t, overrides) {
  const saved = new Map();
  for (const [key, value] of Object.entries(overrides)) {
    saved.set(key, Object.hasOwn(process.env, key) ? process.env[key] : undefined);
    if (value === undefined) delete process.env[key];
    else process.env[key] = String(value);
  }
  t.after(() => {
    for (const [key, prev] of saved.entries()) {
      if (prev === undefined) delete process.env[key];
      else process.env[key] = prev;
    }
  });
}

let cachedPython = null;

/**
 * Locate a real Python 3 interpreter, skipping stub aliases (e.g. WindowsApps python3).
 */
export function findPython() {
  if (cachedPython) return cachedPython;
  const candidates = [process.env.WHALE_PYTHON, 'python', 'python3'].filter(Boolean);
  for (const cmd of candidates) {
    try {
      const out = execFileSync(cmd, ['-c', 'import sys; print(sys.version_info.major)'], {
        encoding: 'utf8',
        timeout: 3000,
        stdio: ['ignore', 'pipe', 'ignore'],
      }).trim();
      if (out === '3') {
        cachedPython = { available: true, cmd };
        return cachedPython;
      }
    } catch {
      // Try next candidate.
    }
  }
  cachedPython = { available: false, cmd: null };
  return cachedPython;
}

/**
 * Minimal in-memory bridge stub for Control/DayDigest/video guard tests.
 * Never opens network sockets or loads real configuration files.
 */
export function createFakeBridge(storage, dbPath, extra = {}) {
  const personaPath = extra.personaPath ?? path.join(os.tmpdir(), 'whale-reg-nonexistent-persona.md');
  const mood = extra.mood ?? {
    defs: {},
    get: () => ({ value: 50 }),
    setValue: () => {},
    getScope: () => ({}),
    getLedger: () => [],
    stmts: { insertEvent: { run: () => {} } },
  };
  return {
    storage,
    runtimePaths: { personaPath },
    cfg: {
      storage: { dbPath },
      behavior: { scenes: {}, commands: { prefix: '鲸', aliases: {} }, poke: {}, trigger: {} },
    },
    mood,
    sceneFacts: { groups: new Map() },
    turnTrace: extra.turnTrace ?? { find: () => null, list: () => [] },
    lastRandomPokeAt: new Map(),
    lastInboundByChat: new Map(),
    sendDirectReply: extra.sendDirectReply ?? (() => {}),
    ...extra,
  };
}

/**
 * Recursively freeze arrays and plain objects to assert immutability.
 */
export function deepFreeze(value) {
  if (value === null || typeof value !== 'object') return value;
  if (Object.isFrozen(value)) return value;
  Object.freeze(value);
  for (const key of Object.keys(value)) {
    deepFreeze(value[key]);
  }
  return value;
}
