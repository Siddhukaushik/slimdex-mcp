// Safe source-file replacement shared by single, insert, and batch edits.
// Writes are serialized per path in this process and require the source to
// still match the text the edit was computed from. A unique temporary file and
// rename prevent a crash from leaving a truncated source file.

import { constants, promises as fs } from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";

const queues = new Map<string, Promise<void>>();
const TRANSIENT_RENAME_ERRORS = new Set(["EPERM", "EACCES", "EBUSY"]);

export async function writeSourceFileAtomic(file: string, expected: string, next: string): Promise<void> {
  const key = path.resolve(file);
  const previous = queues.get(key) ?? Promise.resolve();
  const run = previous.then(async () => {
    const current = await fs.readFile(file, "utf8");
    if (current !== expected) {
      throw new Error("File changed while the edit was being prepared. Re-index and retry. Nothing was written.");
    }

    await fs.access(file, constants.W_OK);
    const stat = await fs.stat(file);
    const temp = `${file}.${process.pid}.${randomUUID()}.tmp`;
    try {
      await fs.writeFile(temp, next, { encoding: "utf8", mode: stat.mode & 0o777, flag: "wx" });
      await fs.chmod(temp, stat.mode & 0o777);
      await renameWithRetry(temp, file);
    } catch (error) {
      await fs.rm(temp, { force: true }).catch(() => {});
      throw error;
    }
  });

  // Keep later writes usable after a failed one while preserving this call's
  // rejection for its caller.
  const queued = run.catch(() => undefined);
  queues.set(key, queued);
  void queued.then(() => {
    if (queues.get(key) === queued) queues.delete(key);
  });
  return run;
}

async function renameWithRetry(temp: string, file: string, attempts = 5): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    try {
      await fs.rename(temp, file);
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code ?? "";
      if (attempt >= attempts || !TRANSIENT_RENAME_ERRORS.has(code)) throw error;
      await new Promise((resolve) => setTimeout(resolve, 5 * 2 ** attempt));
    }
  }
}
