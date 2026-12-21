import { randomUUID } from 'node:crypto';
import { linkSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import * as fs from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';

const wait = new Int32Array(new SharedArrayBuffer(4));
const retryable = new Set(['EEXIST', 'EACCES', 'EPERM', 'EBUSY']);

function reclaimable(raw, stat, { staleMs, protectLive }) {
  const pid = Number.parseInt(raw.trim().split(/\s+/)[0], 10);
  if (Number.isSafeInteger(pid) && pid > 0) {
    try {
      process.kill(pid, 0);
    } catch (err) {
      if (err?.code === 'ESRCH') return true;
    }
    // Capturing a selection can itself wait for the state lock. Do not
    // evict a live settings guard at the legacy empty-lock age threshold.
    if (protectLive) return false;
  }
  return Date.now() - stat.mtimeMs > staleMs;
}

function sameFile(before, after) {
  // Empty locks left by older launchers do not have a token to compare.
  return before.dev === after.dev && before.ino === after.ino && before.mtimeMs === after.mtimeMs;
}

function reclaimSync(file, options) {
  const observed = readFileSync(file, 'utf8');
  const st = statSync(file);
  if (!reclaimable(observed, st, options) || readFileSync(file, 'utf8') !== observed) return false;
  const tombstone = `${file}.${process.pid}.${randomUUID()}.stale`;
  renameSync(file, tombstone);
  let matched = false;
  try {
    matched = sameFile(st, statSync(tombstone)) && readFileSync(tombstone, 'utf8') === observed;
    return matched;
  } finally {
    // An exclusive link cannot overwrite a third owner. If it fails,
    // retain the displaced file rather than unlinking someone else's lock.
    if (!matched) linkSync(tombstone, file);
    unlinkSync(tombstone);
  }
}

async function reclaimAsync(file, options) {
  const observed = await fs.readFile(file, 'utf8');
  const st = await fs.stat(file);
  if (!reclaimable(observed, st, options) || await fs.readFile(file, 'utf8') !== observed) return false;
  const tombstone = `${file}.${process.pid}.${randomUUID()}.stale`;
  await fs.rename(file, tombstone);
  let matched = false;
  try {
    matched = sameFile(st, await fs.stat(tombstone)) && await fs.readFile(tombstone, 'utf8') === observed;
    return matched;
  } finally {
    if (!matched) await fs.link(tombstone, file);
    await fs.unlink(tombstone);
  }
}

export function withFileLockSync(file, options, fn) {
  const deadline = Date.now() + options.timeoutMs;
  const token = `${process.pid} ${randomUUID()}\n`;
  const owns = () => {
    try { return readFileSync(file, 'utf8') === token; } catch { return false; }
  };
  while (Date.now() < deadline) {
    try {
      writeFileSync(file, token, { flag: 'wx', mode: 0o600 });
    } catch (err) {
      if (!retryable.has(err?.code)) return false;
      if (err.code === 'EEXIST') {
        try { if (reclaimSync(file, options)) continue; } catch { /* changed or unreadable */ }
      }
      Atomics.wait(wait, 0, 0, 10);
      continue;
    }
    try {
      return fn(owns);
    } finally {
      try { if (owns()) unlinkSync(file); } catch { /* already released */ }
    }
  }
  return false;
}

export async function withFileLockAsync(file, options, fn) {
  const deadline = Date.now() + options.timeoutMs;
  const token = `${process.pid} ${randomUUID()}\n`;
  const owns = async () => {
    try { return (await fs.readFile(file, 'utf8')) === token; } catch { return false; }
  };
  while (Date.now() < deadline) {
    try {
      await fs.writeFile(file, token, { flag: 'wx', mode: 0o600 });
    } catch (err) {
      if (!retryable.has(err?.code)) return false;
      if (err.code === 'EEXIST') {
        try { if (await reclaimAsync(file, options)) continue; } catch { /* changed or unreadable */ }
      }
      await delay(10);
      continue;
    }
    try {
      return await fn(owns);
    } finally {
      try { if (await owns()) await fs.unlink(file); } catch { /* already released */ }
    }
  }
  return false;
}
