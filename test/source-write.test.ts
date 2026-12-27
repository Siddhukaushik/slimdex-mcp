import { describe, it, expect, afterEach } from "vitest";
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { writeSourceFileAtomic } from "../src/source-write.js";

const roots: string[] = [];

async function makeFile(contents: string): Promise<string> {
  const root = await fs.mkdtemp(path.join(tmpdir(), "slimdex-source-write-"));
  roots.push(root);
  const file = path.join(root, "source.ts");
  await fs.writeFile(file, contents, "utf8");
  return file;
}

afterEach(async () => {
  while (roots.length) await fs.rm(roots.pop()!, { recursive: true, force: true });
});

describe("writeSourceFileAtomic", () => {
  it("writes the replacement and preserves the source file mode", async () => {
    const file = await makeFile("before\n");
    await fs.chmod(file, 0o640);
    const modeBefore = (await fs.stat(file)).mode & 0o777;
    await writeSourceFileAtomic(file, "before\n", "after\n");
    expect(await fs.readFile(file, "utf8")).toBe("after\n");
    expect((await fs.stat(file)).mode & 0o777).toBe(modeBefore);
  });

  it("refuses a stale write without overwriting the newer file", async () => {
    const file = await makeFile("before\n");
    await fs.writeFile(file, "external edit\n", "utf8");
    await expect(writeSourceFileAtomic(file, "before\n", "agent edit\n")).rejects.toThrow(/changed while the edit was being prepared/);
    expect(await fs.readFile(file, "utf8")).toBe("external edit\n");
  });

  it("serializes competing edits and rejects the stale second edit", async () => {
    const file = await makeFile("before\n");
    const first = writeSourceFileAtomic(file, "before\n", "first\n");
    const second = writeSourceFileAtomic(file, "before\n", "second\n");
    const results = await Promise.allSettled([first, second]);
    expect(results[0].status).toBe("fulfilled");
    expect(results[1].status).toBe("rejected");
    expect(await fs.readFile(file, "utf8")).toBe("first\n");
  });
});
