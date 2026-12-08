/**
 * Offline verification of core logic (touches no real Archil disk, calls no LLM).
 *
 * Two things matter most here:
 *  - A7 idempotency: running the same material twice adds nothing the second time
 *  - chunking: appends over 1 MiB split correctly without breaking UTF-8
 */
import assert from "node:assert/strict";
import {
  APPEND_CHUNK_BYTES,
  chunkForAppend,
  makeId,
  parseExistingIds,
  parseFindings,
  toJsonlLine,
  type Finding,
} from "../src/knowledge.js";

let passed = 0;
function check(name: string, fn: () => void) {
  fn();
  passed++;
  console.log(`✅ ${name}`);
}

// ---- id stability ----
check("same URL yields the same id", () => {
  const a = makeId({ source: "https://x.com/a", title: "A", summary: "s1" });
  const b = makeId({ source: "https://x.com/a", title: "A", summary: "s1" });
  assert.equal(a, b);
});

check("different URLs yield different ids", () => {
  const a = makeId({ source: "https://x.com/a", title: "A", summary: "s" });
  const b = makeId({ source: "https://x.com/b", title: "A", summary: "s" });
  assert.notEqual(a, b);
});

check("no URL falls back to title+summary", () => {
  const a = makeId({ title: "T", summary: "S" });
  const b = makeId({ title: "T", summary: "S" });
  assert.equal(a, b);
  const c = makeId({ title: "T", summary: "S2" });
  assert.notEqual(a, c);
});

check("id is shaped like f_<16 hex>", () => {
  const id = makeId({ title: "T", summary: "S" });
  assert.match(id, /^f_[0-9a-f]{16}$/);
});

// ---- parsing tolerance ----
check("empty KB parses to an empty set", () => {
  assert.equal(parseExistingIds("").size, 0);
  assert.equal(parseFindings("").length, 0);
});

check("malformed lines do not affect valid records", () => {
  const jsonl = [
    JSON.stringify({ id: "f_1", date: "2026-12-08", title: "t1", summary: "s1" }),
    "{ this is not json",
    "",
    JSON.stringify({ id: "f_2", date: "2026-12-08", title: "t2", summary: "s2" }),
  ].join("\n");
  assert.equal(parseExistingIds(jsonl).size, 2);
  assert.equal(parseFindings(jsonl).length, 2);
});

// ---- A7 idempotency: simulate two runs ----
const raw = [
  { title: "repo-a", summary: "Released a new version", source: "https://github.com/o/a" },
  { title: "repo-b", summary: "Fixed a memory leak", source: "https://github.com/o/b" },
];

/** Simulate one run's code-level dedup logic (equivalent to the implementation in pipeline.ts). */
function simulateRun(jsonl: string, candidates: typeof raw): { jsonl: string; added: Finding[] } {
  const seen = parseExistingIds(jsonl);
  const added: Finding[] = [];
  for (const c of candidates) {
    const id = makeId(c);
    if (seen.has(id)) continue;
    seen.add(id);
    added.push({ id, date: "2026-12-08", ...c });
  }
  const payload = added.map(toJsonlLine).join("\n") + (added.length ? "\n" : "");
  return { jsonl: jsonl + payload, added };
}

check("first run writes all candidates", () => {
  const r1 = simulateRun("", raw);
  assert.equal(r1.added.length, 2);
  assert.equal(parseFindings(r1.jsonl).length, 2);
});

check("A7: second run adds nothing (idempotent)", () => {
  const r1 = simulateRun("", raw);
  const r2 = simulateRun(r1.jsonl, raw);
  assert.equal(r2.added.length, 0);
  assert.equal(parseFindings(r2.jsonl).length, 2, "record count must not grow");
});

check("A6: incremental run appends only new entries", () => {
  const r1 = simulateRun("", raw);
  const newer = [
    ...raw, // already known
    { title: "repo-c", summary: "Added a compiler backend", source: "https://github.com/o/c" },
  ];
  const r2 = simulateRun(r1.jsonl, newer);
  assert.equal(r2.added.length, 1);
  assert.equal(r2.added[0]?.title, "repo-c");
  assert.equal(parseFindings(r2.jsonl).length, 3);
  // Historical lines are untouched
  assert.ok(r2.jsonl.startsWith(r1.jsonl), "existing lines must remain an untouched prefix");
});

check("duplicates within one batch collapse to one", () => {
  const dup = [...raw, ...raw];
  const r = simulateRun("", dup);
  assert.equal(r.added.length, 2, "in-batch duplicates should be deduped");
});

// ---- chunking ----
check("small text is not chunked", () => {
  assert.equal(chunkForAppend("hello").length, 1);
});

check("oversized text is split", () => {
  const big = "x".repeat(APPEND_CHUNK_BYTES * 2 + 10);
  const chunks = chunkForAppend(big);
  assert.ok(chunks.length >= 3);
  for (const c of chunks) {
    assert.ok(Buffer.byteLength(c, "utf8") <= APPEND_CHUNK_BYTES);
  }
  assert.equal(chunks.join(""), big, "chunks rejoined must equal the original");
});

check("chunking never splits a multi-byte character", () => {
  // Deliberately multi-byte (3 bytes each) so the text straddles the chunk
  // boundary; this is test data, not prose.
  const text = "中".repeat(Math.ceil(APPEND_CHUNK_BYTES / 3) + 100);
  const chunks = chunkForAppend(text);
  assert.equal(chunks.join(""), text);
  for (const c of chunks) {
    assert.equal(Buffer.from(c, "utf8").toString("utf8"), c, "every chunk must be valid UTF-8");
  }
});

console.log("");
console.log(`✅ All ${passed} checks passed`);
