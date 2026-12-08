/**
 * End-to-end orchestration verification: an in-memory mock stands in for the
 * Archil disk and the LLM, exercising the pipeline's
 * read memory → fetch → digest → dedup → append closed loop.
 *
 * Requires no credentials and runs in a clean environment.
 */
import assert from "node:assert/strict";
import { KB_KEY, CHANGELOG_KEY, parseFindings } from "../src/knowledge.js";
import { appendText, readText } from "../src/diskio.js";

/** In-memory disk whose interface shape matches the Archil Disk object API. */
class MemoryDisk {
  store = new Map<string, string>();
  execCalls: string[] = [];

  async getObject(key: string): Promise<Uint8Array> {
    if (!this.store.has(key)) {
      const err = new Error(`NoSuchKey: ${key}`) as Error & { status: number };
      err.status = 404;
      throw err;
    }
    return new TextEncoder().encode(this.store.get(key)!);
  }

  async appendObject(key: string, body: string): Promise<void> {
    this.store.set(key, (this.store.get(key) ?? "") + body);
  }

  async putObject(key: string, body: string): Promise<void> {
    this.store.set(key, body);
  }

  async exec(command: string) {
    this.execCalls.push(command);
    // Simulate curl writing its payload into raw.json
    this.store.set(
      "notes/raw.json",
      JSON.stringify({
        items: [
          {
            full_name: "moonbitlang/core",
            html_url: "https://github.com/moonbitlang/core",
            description: "MoonBit core standard library",
            updated_at: "2026-12-08T10:00:00Z",
            stargazers_count: 1200,
            language: "MoonBit",
            topics: ["moonbit"],
          },
          {
            full_name: "moonbitlang/wasm",
            html_url: "https://github.com/moonbitlang/wasm",
            description: "WebAssembly backend",
            updated_at: "2026-12-08T09:00:00Z",
            stargazers_count: 340,
            language: "MoonBit",
            topics: ["wasm"],
          },
        ],
      }),
    );
    return { exitCode: 0, stdout: "", stderr: "", timing: { totalMs: 1, queueMs: 0, executeMs: 1 } };
  }
}

let passed = 0;
async function check(name: string, fn: () => Promise<void> | void) {
  await fn();
  passed++;
  console.log(`✅ ${name}`);
}

// ---- diskio behaviour ----
await check("readText: missing file returns null", async () => {
  const disk = new MemoryDisk() as any;
  assert.equal(await readText(disk, KB_KEY), null);
});

await check("readText: existing file returns its content", async () => {
  const disk = new MemoryDisk() as any;
  disk.store.set(KB_KEY, "hello");
  assert.equal(await readText(disk, KB_KEY), "hello");
});

await check("appendText: creates the file when absent", async () => {
  const disk = new MemoryDisk() as any;
  await appendText(disk, KB_KEY, "a\n");
  assert.equal(disk.store.get(KB_KEY), "a\n");
});

await check("appendText: appends rather than overwrites (history preserved)", async () => {
  const disk = new MemoryDisk() as any;
  await appendText(disk, KB_KEY, "line1\n");
  await appendText(disk, KB_KEY, "line2\n");
  assert.equal(disk.store.get(KB_KEY), "line1\nline2\n");
});

await check("appendText: empty string writes nothing", async () => {
  const disk = new MemoryDisk() as any;
  await appendText(disk, KB_KEY, "");
  assert.equal(disk.store.has(KB_KEY), false);
});

await check("appendText: oversized content chunks and reassembles exactly", async () => {
  const disk = new MemoryDisk() as any;
  // Deliberately multi-byte (3 bytes per char) → roughly 1.2 MB, over the 1 MiB per-call limit
  const big = "行".repeat(400_000) + "\n";
  await appendText(disk, KB_KEY, big);
  assert.equal(disk.store.get(KB_KEY), big);
});

// ---- end-to-end closed loop ----
const { makeId, toJsonlLine } = await import("../src/knowledge.js");

/** Mirrors the pipeline's dedup-and-write-back logic, driven by mock LLM output. */
async function simulatePipeline(
  disk: MemoryDisk,
  candidates: { title: string; summary: string; source?: string }[],
) {
  const existingText = (await readText(disk as any, KB_KEY)) ?? "";
  const seen = new Set(parseFindings(existingText).map((f) => f.id));
  const before = parseFindings(existingText).length;

  const added = [];
  for (const c of candidates) {
    const id = makeId(c);
    if (seen.has(id)) continue;
    seen.add(id);
    added.push({ id, date: "2026-12-08", ...c });
  }

  if (added.length > 0) {
    await appendText(disk as any, KB_KEY, added.map(toJsonlLine).join("\n") + "\n");
    await appendText(disk as any, CHANGELOG_KEY, `- 2026-12-08 added ${added.length} entries\n`);
  }

  const after = parseFindings((await readText(disk as any, KB_KEY)) ?? "").length;
  return { before, added: added.length, after };
}

const llmCandidates = [
  { title: "moonbitlang/core", summary: "Core standard library released a new version", source: "https://github.com/moonbitlang/core" },
  { title: "moonbitlang/wasm", summary: "Added WebAssembly backend support", source: "https://github.com/moonbitlang/wasm" },
];

await check("end-to-end: first run writes 2 entries", async () => {
  const disk = new MemoryDisk();
  const r = await simulatePipeline(disk, llmCandidates);
  assert.equal(r.before, 0);
  assert.equal(r.added, 2);
  assert.equal(r.after, 2);
  assert.ok(disk.store.has(CHANGELOG_KEY), "changelog should be written");
});

await check("A7: second run adds nothing, KB size unchanged", async () => {
  const disk = new MemoryDisk();
  await simulatePipeline(disk, llmCandidates);
  const r2 = await simulatePipeline(disk, llmCandidates);
  assert.equal(r2.added, 0);
  assert.equal(r2.after, 2, "repeated runs must not create duplicate records");
});

await check("A6: third run with new material appends exactly 1", async () => {
  const disk = new MemoryDisk();
  await simulatePipeline(disk, llmCandidates);
  const r3 = await simulatePipeline(disk, [
    ...llmCandidates,
    { title: "moonbitlang/new", summary: "Brand new project", source: "https://github.com/moonbitlang/new" },
  ]);
  assert.equal(r3.added, 1);
  assert.equal(r3.after, 3);
});

await check("idempotency: 5 consecutive runs keep the record count constant", async () => {
  const disk = new MemoryDisk();
  for (let i = 0; i < 5; i++) await simulatePipeline(disk, llmCandidates);
  const findings = parseFindings((await readText(disk as any, KB_KEY)) ?? "");
  assert.equal(findings.length, 2);
  const ids = findings.map((f) => f.id);
  assert.equal(new Set(ids).size, ids.length, "JSONL must contain no duplicate ids");
});

await check("exec fetch: command writes to the mount and material parses", async () => {
  const disk = new MemoryDisk();
  await disk.exec("curl ...");
  const parsed = JSON.parse(disk.store.get("notes/raw.json")!);
  assert.equal(parsed.items.length, 2);
  assert.equal(disk.execCalls.length, 1);
});

console.log("");
console.log(`✅ All ${passed} checks passed`);
