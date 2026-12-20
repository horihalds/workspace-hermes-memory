/**
 * Small cross-process lock and atomic file write helpers.
 * Locks are directories beside the target file; stale locks are reclaimed.
 */
import * as fs from "node:fs/promises";
import * as path from "node:path";

const DEFAULT_STALE_MS = 30_000;
const DEFAULT_TIMEOUT_MS = 5_000;
const POLL_MS = 25;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function withFileLock(targetPath, fn, options = {}) {
  const staleMs = options.staleMs ?? DEFAULT_STALE_MS;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const lockPath = path.join(path.dirname(targetPath), `.${path.basename(targetPath)}.lock`);
  await fs.mkdir(path.dirname(lockPath), { recursive: true });
  const started = Date.now();
  let acquired = false;
  for (;;) {
    try {
      await fs.mkdir(lockPath);
      acquired = true;
      break;
    } catch (error) {
      if (error?.code !== "EEXIST") throw error;
      try {
        const stat = await fs.stat(lockPath);
        if (Date.now() - stat.mtimeMs > staleMs) {
          await fs.rm(lockPath, { recursive: true, force: true });
          continue;
        }
      } catch { /* lock vanished, retry */ }
      if (Date.now() - started > timeoutMs) {
        throw new Error(`Timed out waiting for lock on ${targetPath}`);
      }
      await sleep(POLL_MS);
    }
  }
  try {
    return await fn();
  } finally {
    if (acquired) {
      try { await fs.rm(lockPath, { recursive: true, force: true }); } catch { /* ignore */ }
    }
  }
}

export async function atomicWriteFile(filePath, content) {
  const dir = path.dirname(filePath);
  await fs.mkdir(dir, { recursive: true });
  const tmpDir = await fs.mkdtemp(path.join(dir, ".tmp-"));
  const tmpPath = path.join(tmpDir, "write.tmp");
  try {
    await fs.writeFile(tmpPath, content, "utf-8");
    await fs.rename(tmpPath, filePath);
  } finally {
    try { await fs.rm(tmpDir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
}
