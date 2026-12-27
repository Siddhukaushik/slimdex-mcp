import { describe, it, expect, afterEach, vi } from "vitest";
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { buildOrRefresh } from "../src/indexer.js";
import { loadIndex } from "../src/store.js";

const roots: string[] = [];

async function makeRepo(files: Record<string, string>): Promise<string> {
  const root = await fs.mkdtemp(path.join(tmpdir(), "slimdex-index-reliability-"));
  roots.push(root);
  for (const [rel, body] of Object.entries(files)) {
    const full = path.join(root, rel);
    await fs.mkdir(path.dirname(full), { recursive: true });
    await fs.writeFile(full, body, "utf8");
  }
  return root;
}

afterEach(async () => {
  vi.restoreAllMocks();
  while (roots.length) await fs.rm(roots.pop()!, { recursive: true, force: true });
});

describe("index refresh integrity", () => {
  it("preserves entries under a directory that could not be scanned, even on force", async () => {
    const root = await makeRepo({ "src/keep.ts": "export function keepMe() {}\n", "other.ts": "export function other() {}\n" });
    await buildOrRefresh(root, true);

    const originalReaddir = fs.readdir.bind(fs);
    vi.spyOn(fs, "readdir").mockImplementation(((target: fs.PathLike, options?: any) => {
      if (path.resolve(String(target)) === path.join(root, "src")) {
        return Promise.reject(Object.assign(new Error("simulated permission failure"), { code: "EACCES" }));
      }
      return originalReaddir(target, options);
    }) as typeof fs.readdir);

    const refreshed = await buildOrRefresh(root, true);
    expect(refreshed.incompletePaths).toContain("src");
    expect(refreshed.index.files["src/keep.ts"]?.symbols.map((s) => s.name)).toContain("keepMe");
    expect(refreshed.index.files["other.ts"]?.symbols.map((s) => s.name)).toContain("other");
  });

  it("refuses a root scan failure without replacing the previous index", async () => {
    const root = await makeRepo({ "keep.ts": "export function keepMe() {}\n" });
    await buildOrRefresh(root, true);

    const originalReaddir = fs.readdir.bind(fs);
    vi.spyOn(fs, "readdir").mockImplementation(((target: fs.PathLike, options?: any) => {
      if (path.resolve(String(target)) === root) {
        return Promise.reject(Object.assign(new Error("simulated permission failure"), { code: "EACCES" }));
      }
      return originalReaddir(target, options);
    }) as typeof fs.readdir);

    await expect(buildOrRefresh(root, true)).rejects.toThrow(/previous index was preserved/);
    expect((await loadIndex(root)).files["keep.ts"]?.symbols.map((s) => s.name)).toContain("keepMe");
  });

  it("preserves an old file entry when that file cannot be read during a forced refresh", async () => {
    const root = await makeRepo({ "src/keep.ts": "export function keepMe() {}\n" });
    await buildOrRefresh(root, true);

    const originalReadFile = fs.readFile.bind(fs);
    vi.spyOn(fs, "readFile").mockImplementation(((target: fs.PathLike, options?: any) => {
      if (path.resolve(String(target)) === path.join(root, "src/keep.ts")) {
        return Promise.reject(Object.assign(new Error("simulated read failure"), { code: "EACCES" }));
      }
      return originalReadFile(target, options);
    }) as typeof fs.readFile);

    const refreshed = await buildOrRefresh(root, true);
    expect(refreshed.incompletePaths).toContain("src/keep.ts");
    expect(refreshed.index.files["src/keep.ts"]?.symbols.map((s) => s.name)).toContain("keepMe");
  });

  it("reparses content changed with the same size and mtime", async () => {
    const root = await makeRepo({ "src/value.ts": "export function alpha() { return 1; }\n" });
    await buildOrRefresh(root, true);

    const file = path.join(root, "src/value.ts");
    const initial = await fs.stat(file);
    // Use whole-second mtime so the fixture behaves the same on filesystems
    // with different timestamp precision.
    await fs.utimes(file, initial.atime, Math.floor(initial.mtimeMs / 1000));
    await buildOrRefresh(root);
    const before = await fs.stat(file);
    await new Promise((resolve) => setTimeout(resolve, 15));
    await fs.writeFile(file, "export function bravo() { return 2; }\n", "utf8");
    await fs.utimes(file, before.atime, before.mtime);
    const after = await fs.stat(file);
    expect(after.size).toBe(before.size);
    expect(after.mtimeMs).toBe(before.mtimeMs);

    const refreshed = await buildOrRefresh(root);
    expect(refreshed.parsed).toBe(1);
    expect(refreshed.index.files["src/value.ts"]?.symbols.map((s) => s.name)).toContain("bravo");
  });
});
