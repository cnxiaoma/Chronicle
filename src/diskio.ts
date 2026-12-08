import type { Disk } from "disk";
import {
  APPEND_CHUNK_BYTES,
  chunkForAppend,
} from "./knowledge.js";

/** Read a text file; returns null when it does not exist (treated as an empty KB). */
export async function readText(disk: Disk, key: string): Promise<string | null> {
  try {
    return new TextDecoder().decode(await disk.getObject(key));
  } catch (err) {
    // Under S3 semantics a missing object is a 404; other errors should surface.
    const status = (err as { status?: number; statusCode?: number })?.status
      ?? (err as { statusCode?: number })?.statusCode;
    if (status === 404) return null;
    const message = err instanceof Error ? err.message : String(err);
    if (/NoSuchKey|not found|404/i.test(message)) return null;
    throw err;
  }
}

/**
 * Append text to a file on the disk, chunked automatically at the 1 MiB limit.
 *
 * appendObject is not idempotent and the SDK does not auto-retry it (a retry
 * would duplicate bytes), so no retry is added here either; failures propagate
 * to the caller.
 */
export async function appendText(disk: Disk, key: string, text: string): Promise<void> {
  if (!text) return;
  for (const chunk of chunkForAppend(text, APPEND_CHUNK_BYTES)) {
    await disk.appendObject(key, chunk);
  }
}

/** Record an error in errors.log; never throws (logging must not derail the run). */
export async function logError(disk: Disk, key: string, message: string): Promise<void> {
  const line = `${new Date().toISOString()} ${message.replace(/\s+/g, " ").trim()}\n`;
  try {
    await appendText(disk, key, line);
  } catch {
    // Swallowed: a failed log write must not affect the main flow.
  }
}
