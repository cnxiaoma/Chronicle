import { createHash } from "node:crypto";

/**
 * A single knowledge record.
 *
 * `id` is the sole basis for deduplication: it must be derived deterministically
 * from content, never generated freely by the LLM. Otherwise the same material
 * would yield a different id on each run and deduplication would break.
 */
export type Finding = {
  id: string;
  date: string;
  title: string;
  summary: string;
  source?: string;
};

/**
 * Paths on the disk.
 *
 * Note: keys for the Archil object API (getObject / putObject / appendObject)
 * are paths *relative to the disk root* with no leading slash, whereas inside
 * disk.exec() the disk is mounted at /mnt/archil and commands need absolute
 * paths. The two must be maintained as a pair — getting them wrong makes an
 * empty knowledge base look like "no history yet".
 */
export const KB_KEY = "notes/knowledge.jsonl";
export const CHANGELOG_KEY = "notes/changelog.md";
export const RAW_KEY = "notes/raw.json";
export const ERROR_LOG_KEY = "notes/errors.log";

/** Where the disk is mounted inside exec(); absolute command paths derive from it. */
export const MOUNT_ROOT = "/mnt/archil";

export const KB_PATH = `${MOUNT_ROOT}/${KB_KEY}`;
export const RAW_PATH = `${MOUNT_ROOT}/${RAW_KEY}`;

/** Chunk size for appends: appendObject accepts at most 1 MiB per call. */
export const APPEND_CHUNK_BYTES = 1024 * 1024;

/**
 * Derive a stable id from the material's content.
 *
 * Prefers the source URL (naturally unique and stable); falls back to
 * title + summary when no URL is available. The result looks like
 * `f_<16 hex>` — fixed length, easy to compare by eye in logs.
 */
export function makeId(f: Pick<Finding, "source" | "title" | "summary">): string {
  const basis = f.source?.trim()
    ? `src:${f.source.trim()}`
    : `txt:${f.title.trim()}\n${f.summary.trim()}`;
  return `f_${createHash("sha256").update(basis).digest("hex").slice(0, 16)}`;
}

/**
 * Parse the set of ids already in the knowledge base — the dedup basis.
 *
 * Fault-tolerant by design: blank lines and malformed lines (JSON parse
 * failures) are skipped rather than thrown. The knowledge base accumulates
 * across many runs; one bad line must not take the whole agent down.
 */
export function parseExistingIds(jsonl: string): Set<string> {
  const ids = new Set<string>();
  for (const line of jsonl.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const parsed = JSON.parse(trimmed) as { id?: unknown };
      if (typeof parsed.id === "string" && parsed.id) ids.add(parsed.id);
    } catch {
      // Skip malformed lines; other records are unaffected.
    }
  }
  return ids;
}

/** Parse the whole knowledge base, for counting and display. */
export function parseFindings(jsonl: string): Finding[] {
  const out: Finding[] = [];
  for (const line of jsonl.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const parsed = JSON.parse(trimmed) as Finding;
      if (parsed && typeof parsed.id === "string") out.push(parsed);
    } catch {
      // Same tolerance as parseExistingIds.
    }
  }
  return out;
}

/** Serialize one record as a single JSONL line (no trailing newline). */
export function toJsonlLine(f: Finding): string {
  return JSON.stringify({
    id: f.id,
    date: f.date,
    title: f.title,
    summary: f.summary,
    ...(f.source ? { source: f.source } : {}),
  });
}

/**
 * Split text into chunks no larger than the limit, for appendObject.
 *
 * Splits on UTF-8 character boundaries so a multi-byte character is never cut
 * in half, which would produce invalid JSON.
 */
export function chunkForAppend(text: string, limit = APPEND_CHUNK_BYTES): string[] {
  const bytes = Buffer.from(text, "utf8");
  if (bytes.byteLength <= limit) return [text];

  const chunks: string[] = [];
  let current = "";
  let currentBytes = 0;

  for (const char of text) {
    const size = Buffer.byteLength(char, "utf8");
    if (currentBytes + size > limit) {
      chunks.push(current);
      current = "";
      currentBytes = 0;
    }
    current += char;
    currentBytes += size;
  }
  if (current) chunks.push(current);
  return chunks;
}
