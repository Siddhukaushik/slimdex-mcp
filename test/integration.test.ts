// End-to-end tests through the real MCP server over stdio.
//
// These exist because the unit suite covers the *functions* but not the tool
// handlers that wrap them, and because `npm run smoke` only proved the server
// responded — it asserted nothing, so a tool could return confident nonsense and
// still "pass". Every tool exercised here previously had zero assertions.
//
// Runs against a temporary fixture repo rather than this one: assertions stay
// stable as the real source changes, and memory_save writes land in a temp dir
// instead of polluting the developer's own .slimdex/memory.json.

import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { promises as fs } from "node:fs";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const SERVER = path.resolve("dist/index.js");
const built = existsSync(SERVER);

let root = "";
let client: Client;

async function call(name: string, args: Record<string, unknown> = {}): Promise<string> {
  const r: any = await client.callTool({ name, arguments: args });
  return r.content.map((c: any) => c.text ?? "").join("\n");
}

const FILES: Record<string, string> = {
  "src/math.ts": [
    "export function add(a: number, b: number): number {",
    "  return a + b;",
    "}",
    "",
    "export function unused(): void {}",
  ].join("\n"),
  "src/stale.ts": ["export function staleTarget() {", "  return 1;", "}"].join("\n"),
  // A class with nested methods, for drop detection: rewriting the class by
  // name means the old body is never in front of the caller, so a `body` that
  // silently loses a method is the failure mode replace_symbol has to catch.
  "src/widget.ts": [
    "export class Widget {",
    "  paint() {",
    "    return 1;",
    "  }",
    "  reset() {",
    "    return 2;",
    "  }",
    "}",
  ].join("\n"),
  "src/app.ts": [
    'import { add } from "./math.js";',
    "",
    "export class Calculator {",
    "  run(a: number, b: number) {",
    "    return add(a, b);",
    "  }",
    "}",
    "",
    "// A template literal that must NOT produce symbols:",
    "export const HELP = `call function ghost() or class Phantom {`;",
  ].join("\n"),
  "lib/util.py": ["def helper(x):", "    return x * 2", "", "class Box:", "    def open(self):", "        return 1"].join("\n"),
  "test/math.test.ts": [
    'import { add } from "../src/math.js";',
    'describe("arithmetic", () => {',
    '  it("sums two numbers", () => {',
    "    expect(add(1, 2)).toBe(3);",
    "  });",
    "});",
  ].join("\n"),
};

beforeAll(async () => {
  if (!built) return;
  root = await fs.mkdtemp(path.join(tmpdir(), "slimdex-it-"));
  for (const [rel, body] of Object.entries(FILES)) {
    const full = path.join(root, rel);
    await fs.mkdir(path.dirname(full), { recursive: true });
    await fs.writeFile(full, body, "utf8");
  }
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [SERVER],
    env: { ...process.env, SLIMDEX_ROOT: root } as Record<string, string>,
  });
  client = new Client({ name: "integration", version: "1.0.0" });
  await client.connect(transport);
  await call("index_repo");
}, 60_000);

afterAll(async () => {
  if (!built) return;
  await client?.close();
  await fs.rm(root, { recursive: true, force: true }).catch(() => {});
});

describe.skipIf(!built)("MCP server end to end", () => {
  it("exposes its full tool set", async () => {
    const names = (await client.listTools()).tools.map((t) => t.name);
    for (const t of ["index_repo", "read_lines", "get_context", "dep_graph", "batch"]) {
      expect(names).toContain(t);
    }
  });

  it("does not mark replace_symbol idempotent because INSERT mode duplicates on retry", async () => {
    const tools = (await client.listTools()).tools;
    const replaceSymbol = tools.find((t) => t.name === "replace_symbol");
    expect(replaceSymbol).toBeDefined();
    expect(replaceSymbol?.annotations?.idempotentHint).not.toBe(true);
    expect(replaceSymbol?.annotations?.destructiveHint).toBe(true);
  });

  it("index_repo reports what it indexed", async () => {
    const out = await call("index_repo");
    expect(out).toMatch(/Indexed \d+ files/);
    expect(out).toMatch(/symbols indexed: \d+/);
  });

  it("repo_map lists directories with counts", async () => {
    const out = await call("repo_map", { depth: 2 });
    expect(out).toContain("src");
    expect(out).toContain("lib");
  });

  // ---- previously untested tools ----

  it("read_lines returns exactly the requested range, numbered", async () => {
    const out = await call("read_lines", { path: "src/math.ts", start: 1, end: 2 });
    expect(out).toContain("return a + b;");
    expect(out).not.toContain("unused"); // line 5 must not leak in
  });

  it("get_file_skeleton elides bodies but keeps signatures", async () => {
    const out = await call("get_file_skeleton", { path: "src/math.ts" });
    expect(out).toContain("add");
    expect(out).not.toContain("return a + b;"); // body is elided
  });

  it("get_file_skeleton does not invent symbols from a template literal", async () => {
    const out = await call("get_file_skeleton", { path: "src/app.ts" });
    expect(out).toContain("Calculator");
    expect(out).not.toContain("ghost");
    expect(out).not.toContain("Phantom");
  });

  it("find_definition locates a symbol as path:line:col", async () => {
    const out = await call("find_definition", { name: "add" });
    expect(out).toMatch(/src\/math\.ts:1:\d+/);
  });

  it("find_references finds the call site and its enclosing symbol", async () => {
    const out = await call("find_references", { name: "add" });
    expect(out).toContain("src/app.ts");
  });

  it("get_context assembles multiple sections in one response", async () => {
    const out = await call("get_context", { name: "add", include: ["definition", "signature", "callers"] });
    expect(out).toContain("add");
    expect(out).toMatch(/src\/math\.ts/);
  });

  it("get_context honours maxChars and says so when it truncates", async () => {
    const out = await call("get_context", { name: "add", maxChars: 500 });
    expect(out.length).toBeLessThanOrEqual(700); // cap plus the truncation notice
  });

  it("get_symbol_context returns just the one function body", async () => {
    const out = await call("get_symbol_context", { name: "add" });
    expect(out).toContain("return a + b;");
    expect(out).not.toContain("unused");
  });

  it("get_symbol_context pulls several bodies in one call via names", async () => {
    const out = await call("get_symbol_context", { names: ["add", "helper"] });
    expect(out).toContain("return a + b;"); // add's body (src/math.ts)
    expect(out).toContain("return x * 2"); // helper's body (lib/util.py)
    expect(out).not.toContain("unused"); // neighbours still excluded
  });

  it("get_symbol_context names batch reports a miss inline without failing the rest", async () => {
    const out = await call("get_symbol_context", { names: ["add", "no_such_symbol"] });
    expect(out).toContain("return a + b;");
    expect(out).toContain('No definition indexed for "no_such_symbol"');
  });

  it("dep_graph resolves an internal import", async () => {
    const out = await call("dep_graph", { mode: "imports", target: "src/app.ts" });
    expect(out).toContain("math");
  });

  it("dep_graph renders mermaid", async () => {
    const out = await call("dep_graph", { mode: "mermaid", root: "src/app.ts", depth: 2 });
    expect(out).toMatch(/graph|flowchart/i);
  });

  it("batch runs several calls in one request", async () => {
    const out = await call("batch", {
      calls: [
        { tool: "find_definition", args: { name: "add" } },
        { tool: "read_lines", args: { path: "src/math.ts", start: 1, end: 1 } },
      ],
    });
    expect(out).toContain("src/math.ts");
    expect(out).toContain("export function add");
  });

  it("adds a follow-on recommendation to direct and batched tool results", async () => {
    expect(await call("find_definition", { name: "add" })).toContain("Next: use get_symbol_context");
    const out = await call("batch", { calls: [{ tool: "find_definition", args: { name: "add" } }] });
    expect(out).toContain("Next: use get_symbol_context");
  });

  it("batch validates each sub-call against the tool schema", async () => {
    const out = await call("batch", { calls: [{ tool: "search_code", args: { query: "return" } }] });
    expect(out).toMatch(/invalid arguments.*pattern/i);
    expect(out).not.toMatch(/scan cap reached/i);
  });

  it("search_code reports path:line:col matches", async () => {
    const out = await call("search_code", { pattern: "return" });
    expect(out).toMatch(/:\d+:\d+/);
  });

  it("search_code hints regex mode when an alternation pattern matches nothing literally", async () => {
    // `add|helper` as a LITERAL matches nothing (the pipe isn't in the source),
    // even though both names exist — the exact trap that sent a field session to grep.
    const out = await call("search_code", { pattern: "add|helper" });
    expect(out).toMatch(/0 of 0|0\/0/);
    expect(out).toMatch(/regex mode is OFF|regex:true/);
  });

  it("search_code hints re-indexing when a plain term genuinely isn't found", async () => {
    const out = await call("search_code", { pattern: "zzz_no_such_term_zzz" });
    expect(out).toMatch(/indexed file|index_repo/);
  });

  it("search_symbols finds a Python declaration", async () => {
    const out = await call("search_symbols", { query: "helper" });
    expect(out).toContain("lib/util.py");
  });

  it("search_symbols refuses an empty query instead of dumping every symbol", async () => {
    const out = await call("search_symbols", { query: "" });
    expect(out).toMatch(/query must contain/i);
    expect(out).not.toContain("Calculator");
  });

  it("outline_file lists declarations with line numbers", async () => {
    const out = await call("outline_file", { path: "lib/util.py" });
    expect(out).toContain("helper");
    expect(out).toContain("Box");
  });

  // ---- memory: save / search / list / delete round trip ----

  it("round-trips a memory fact through save, search, list and delete", async () => {
    const saved = await call("memory_save", { text: "the parser seam lives in src/parser.ts", tags: ["arch"] });
    const id = saved.match(/[0-9a-f]{6,}/)?.[0];
    expect(id).toBeTruthy();

    expect(await call("memory_search", { query: "parser seam" })).toContain("parser seam");
    expect(await call("memory_list")).toContain("parser seam");

    await call("memory_delete", { id });
    expect(await call("memory_list")).not.toContain("parser seam");
  });

  it("stats counts the calls it has served", async () => {
    const out = await call("stats");
    expect(out).toMatch(/index_repo|TOTAL/);
  });

  it("recap reconstructs prior activity with no memory_save involved", async () => {
    await call("find_references", { name: "add" }); // leaves a breadcrumb automatically
    const out = await call("recap");
    expect(out).toContain("add");
    expect(out).toMatch(/files examined|symbols looked up/);
  });

  it("stats reports skeleton follow-through once skeletons were called", async () => {
    await call("get_file_skeleton", { path: "src/math.ts" });
    const out = await call("stats");
    expect(out).toMatch(/read mix: \d+ skeleton/);
  });

  // ---- test linkage, onboarding brief, and the write side ----

  it("find_tests points to the test that exercises a symbol", async () => {
    const out = await call("find_tests", { name: "add" });
    expect(out).toContain("test/math.test.ts");
  });

  it("find_tests flags a symbol with no test coverage", async () => {
    const out = await call("find_tests", { name: "unused" });
    expect(out).toMatch(/No tests reference/i);
  });

  it("brief synthesizes a repo summary and checks memory against the index", async () => {
    const out = await call("brief");
    expect(out).toContain("Onboarding brief");
    expect(out).toMatch(/indexed file|symbol/);
  });

  it("search_intent ranks a symbol by natural-language intent", async () => {
    const out = await call("search_intent", { query: "add two numbers" });
    expect(out).toContain("add");
    expect(out).toMatch(/src\/math\.ts:\d+/);
  });

  it("context_pack assembles ranked symbols, connections and bodies in one call", async () => {
    const out = await call("context_pack", { query: "add numbers calculator" });
    expect(out).toContain("Context pack for");
    expect(out).toContain("Relevant symbols");
    expect(out).toContain("add");
    expect(out).toContain("Key bodies:");
  });

  it("digest_save then digest_get round-trips with a freshness verdict", async () => {
    await call("digest_save", { text: "Calculator app: math.ts adds, app.ts wraps it.", covers: ["src"] });
    const out = await call("digest_get");
    expect(out).toContain("Architecture digest");
    expect(out).toContain("math.ts adds");
    expect(out).toMatch(/✓|⚠/); // a freshness verdict is present
  });

  it("replace_symbol overwrites a body by name, snapshots first, re-indexes", async () => {
    const out = await call("replace_symbol", {
      name: "unused",
      body: 'export function unused(): string {\n  return "now used";\n}',
    });
    expect(out).toMatch(/Replaced/);
    expect(out).toMatch(/snapshot saved/);
    // the new body is really on disk and immediately queryable via the index
    const body = await call("get_symbol_context", { name: "unused" });
    expect(body).toContain('return "now used"');
  });

  it("search_code refuses to report a stale zero, and finds the new file", async () => {
    // The file list comes from the INDEX, so a file created since index_repo is
    // never scanned — and the caller reads "no matches" as absence and goes
    // looking elsewhere. Reported from a real session.
    await fs.writeFile(
      path.join(root, "src", "late-a.ts"),
      "export function lateArrival() {\n  return 'needle-alpha';\n}\n",
      "utf8"
    );
    const out = await call("search_code", { pattern: "needle-alpha" });
    expect(out).toMatch(/late-a\.ts/);
    expect(out).toMatch(/index was stale/);
  });

  it("find_definition refreshes before reporting a symbol absent", async () => {
    await fs.writeFile(
      path.join(root, "src", "late-b.ts"),
      "export function lateBloomer() {\n  return 2;\n}\n",
      "utf8"
    );
    const out = await call("find_definition", { name: "lateBloomer" });
    expect(out).toMatch(/late-b\.ts/);
    expect(out).toMatch(/it was stale/);
  });

  it("find_definition still reports a genuine miss, having re-checked", async () => {
    const out = await call("find_definition", { name: "definitelyNotHere" });
    expect(out).toMatch(/No definition indexed/);
    expect(out).toMatch(/refreshed and re-checked/);
  });

  it("replace_symbol names a nested definition the new body dropped", async () => {
    // The one safety property a generic edit tool had that this did not: handing
    // over old_string is proof you know what you are overwriting. Addressing by
    // name is cheaper precisely because the old body is NOT in front of you, so
    // the tool has to say what went missing or the saving is bought with risk.
    const out = await call("replace_symbol", {
      name: "Widget",
      body: ["export class Widget {", "  paint() {", "    return 99;", "  }", "}"].join("\n"),
    });
    expect(out).toMatch(/Replaced/);
    expect(out).toMatch(/line\(s\) removed/);
    expect(out).toMatch(/not the new one: reset/);
  });

  it("replace_symbol stays quiet when the body kept everything", async () => {
    const out = await call("replace_symbol", {
      name: "staleTarget",
      body: ["export function staleTarget() {", "  return 42;", "}"].join("\n"),
    });
    expect(out).toMatch(/Replaced/);
    expect(out).not.toMatch(/not the new one/);
  });

  it("replace_symbol refuses an unknown symbol instead of writing", async () => {
    const out = await call("replace_symbol", { name: "noSuchSymbol", body: "x" });
    expect(out).toMatch(/No definition indexed/i);
  });

  it("replace_symbol re-indexes a file changed since indexing, then splices it correctly", async () => {
    // This asserted a refusal until a real session showed what the refusal
    // cost: mixing slimdex writes with an ordinary edit tool is normal, and
    // every mix bought an index_repo plus a retry. Re-resolving a NAME against a
    // fresh parse is safe, so the server now does that work itself.
    //
    // mtime is deliberately restored, which is the hard case: staleness is
    // caught by content hash, but the incremental build skips on mtime, so this
    // only passes if the re-index is forced to look at this file again.
    const file = path.join(root, "src", "stale.ts");
    const stat = await fs.stat(file);
    const changed = ["// inserted after indexing", await fs.readFile(file, "utf8")].join("\n");
    await fs.writeFile(file, changed, "utf8");
    await fs.utimes(file, stat.atime, stat.mtime); // defeat an mtime-only guard

    const out = await call("replace_symbol", {
      name: "staleTarget",
      body: "export function staleTarget() {\n  return 2;\n}",
    });
    expect(out).toMatch(/Replaced/);
    const after = await fs.readFile(file, "utf8");
    // The inserted line shifted staleTarget down by one. A stale range would
    // have overwritten the comment instead of the function.
    expect(after).toContain("// inserted after indexing");
    expect(after).toContain("return 2");
    await call("index_repo");
  });

  it("replace_symbol still refuses an explicit path+line it cannot re-resolve", async () => {
    // The line came from the caller, computed against state that has since
    // moved. Silently retargeting it is how the wrong function gets overwritten,
    // so this is the one case that must keep costing a round-trip.
    const file = path.join(root, "src", "stale.ts");
    const before = await fs.readFile(file, "utf8");
    await fs.writeFile(file, `// another insertion\n${before}`, "utf8");

    const out = await call("replace_symbol", {
      path: "src/stale.ts",
      line: 1,
      body: "export function staleTarget() {\n  return 3;\n}",
    });
    expect(out).toMatch(/changed since index_repo/i);
    expect(await fs.readFile(file, "utf8")).toBe(`// another insertion\n${before}`);
    await call("index_repo");
  });

  it("replace_symbol refuses a path outside the repo root", async () => {
    const out = await call("replace_symbol", { path: "../../../etc/hosts", line: 1, body: "x" });
    expect(out.toLowerCase()).toMatch(/escapes project root|cannot resolve/);
  });

  // ---- error handling ----

  it("rejects a path outside the repo root instead of reading it", async () => {
    const out = await call("read_lines", { path: "../../../etc/passwd", start: 1, end: 1 });
    expect(out.toLowerCase()).toMatch(/outside|escape|invalid|not found/);
  });

  it("rejects reads through an in-repo symlink that resolves outside the root", async () => {
    const outside = await fs.mkdtemp(path.join(tmpdir(), "slimdex-outside-"));
    const link = path.join(root, "escape-link");
    try {
      await fs.writeFile(path.join(outside, "secret.txt"), "outside secret", "utf8");
      await fs.symlink(outside, link, process.platform === "win32" ? "junction" : "dir");
      const out = await call("read_lines", { path: "escape-link/secret.txt", start: 1, end: 1 });
      expect(out).toMatch(/escapes project root via symlink/i);
      expect(out).not.toContain("outside secret");
    } finally {
      await fs.unlink(link).catch(() => {});
      await fs.rm(outside, { recursive: true, force: true });
    }
  });

  it("returns a terse message for a symbol that does not exist", async () => {
    const out = await call("find_definition", { name: "definitelyNotARealSymbol" });
    expect(out.toLowerCase()).toMatch(/no|not found|0/);
  });
});
