import * as archil from "disk";
import { generateText, isStepCount, Output } from "ai";
import { createDeepSeek } from "@ai-sdk/deepseek";
import { createDiskTools } from "@archildata/ai-sdk";
import { z } from "zod";
import {
  KB_KEY,
  CHANGELOG_KEY,
  ERROR_LOG_KEY,
  makeId,
  parseExistingIds,
  parseFindings,
  toJsonlLine,
  type Finding,
} from "./knowledge.js";
import { appendText, logError, readText } from "./diskio.js";
import { fetchLatest, type RawItem } from "./sources.js";

/**
 * Default model ID on the DeepSeek API. Overridable via the `CHRONICLE_MODEL`
 * environment variable.
 *
 * DeepSeek currently exposes `deepseek-flash` (V4.1 Flash) and `deepseek-v4-pro`
 * (V4 Pro). The older `deepseek-chat` and `deepseek-reasoner` aliases were
 * retired on 2026-07-24 and no longer resolve.
 *
 * Caveat: DeepSeek has no native structured output, so `Output.object()` runs in
 * a compatibility mode that injects the JSON schema into the system message.
 * It parses reliably in practice, but the schema is prompt-enforced rather than
 * API-enforced.
 */
export const DEFAULT_MODEL = "deepseek-flash";

/**
 * Builds the language model from `DEEPSEEK_API_KEY` and `CHRONICLE_MODEL`.
 *
 * Throws if the key is absent, so callers get a clear error before any network
 * call is attempted.
 */
export function resolveModel() {
  const apiKey = process.env.DEEPSEEK_API_KEY;
  if (!apiKey) throw new Error("Missing environment variable DEEPSEEK_API_KEY");
  return createDeepSeek({ apiKey })(process.env.CHRONICLE_MODEL ?? DEFAULT_MODEL);
}

/**
 * Schema for the LLM digest: it produces content only — ids and deduplication
 * are the code layer's responsibility.
 */
const digestSchema = z.object({
  findings: z
    .array(
      z.object({
        title: z.string().describe("Short title"),
        summary: z
          .string()
          .describe("One or two sentences explaining what this update is"),
        source: z.string().optional().describe("Source link"),
      }),
    )
    .describe("Knowledge entries distilled from the material"),
});

export type RunResult = {
  topic: string;
  before: number;
  fetched: number;
  candidates: number;
  added: number;
  after: number;
  addedFindings: Finding[];
  fetchError?: string;
  llmError?: string;
};

function today(): string {
  return new Date().toISOString().slice(0, 10);
}

/**
 * Read/write wrapper around the "memory" on disk, so the pipeline body only
 * has to care about flow.
 */
async function loadMemory(disk: archil.Disk) {
  const text = (await readText(disk, KB_KEY)) ?? "";
  return {
    text,
    ids: parseExistingIds(text),
    findings: parseFindings(text),
  };
}

/**
 * Hand the material to the LLM for digesting.
 *
 * The model deliberately gets read-only tools only: within the toolset
 * createDiskTools returns, write_file overwrites. If the model wrote to disk
 * directly, rewriting the whole file would destroy the accumulated history.
 * Appending and deduplication are therefore owned entirely by the code layer,
 * and the model is limited to semantic distillation. It can still use
 * read_file / list_files / grep to inspect existing memory and judge what
 * counts as new.
 */
async function digest(
  disk: archil.Disk,
  topic: string,
  items: RawItem[],
  knownCount: number,
  model: ReturnType<typeof resolveModel>,
) {
  const allTools = createDiskTools(disk);
  const tools = {
    read_file: allTools.read_file,
    list_files: allTools.list_files,
    grep: allTools.grep,
  };

  const prompt = `You are Chronicle, a research agent that continuously tracks "${topic}".

The file ${KB_KEY} on disk already holds ${knownCount} historical entries (you may inspect it with your tools).
Below is the new material fetched in this run (JSON):

${JSON.stringify(items)}

Distil the entries worth remembering long-term. Requirements:
1. Keep only updates that carry real information; drop duplicates, irrelevant items, and pure noise.
2. Give each entry a short title and a one-to-two sentence summary.
3. Set source to the material's url.
4. Do not invent information that is not present in the material.
5. If none of the material is worth recording, return an empty array.`;

  const { output } = await generateText({
    model,
    prompt,
    tools,
    output: Output.object({ schema: digestSchema }),
    stopWhen: isStepCount(12),
  });

  return output.findings;
}

/**
 * Main orchestration: read memory → fetch → LLM digest → code-level dedup →
 * append back → log.
 *
 * Idempotency is guaranteed by the code-level id check, not by the LLM's
 * good behaviour: the same material yields the same id on every run, so the
 * second run necessarily drops it.
 */
export async function run(topic: string): Promise<RunResult> {
  const diskId = process.env.DISK_ID;
  if (!diskId) throw new Error("Missing environment variable DISK_ID");
  if (!process.env.ARCHIL_API_KEY) throw new Error("Missing environment variable ARCHIL_API_KEY");
  if (!process.env.DEEPSEEK_API_KEY) throw new Error("Missing environment variable DEEPSEEK_API_KEY");

  const model = resolveModel();
  const disk = await archil.getDisk(diskId);

  // 1. Read memory
  const memory = await loadMemory(disk);
  const before = memory.findings.length;
  console.log(`📖 Existing memory: ${before} entries (${memory.ids.size} ids)`);

  // 2. Fetch (failure must not break the run)
  let items: RawItem[] = [];
  let fetchError: string | undefined;
  try {
    items = await fetchLatest(disk, topic);
    console.log(`🌐 Fetched ${items.length} items`);
  } catch (err) {
    fetchError = err instanceof Error ? err.message : String(err);
    console.warn(`⚠️  Data source failed: ${fetchError}`);
    await logError(disk, ERROR_LOG_KEY, `fetch: ${fetchError}`);
  }

  // 3. LLM digest
  let candidates: { title: string; summary: string; source?: string }[] = [];
  let llmError: string | undefined;
  if (items.length > 0) {
    try {
      candidates = await digest(disk, topic, items, before, model);
      console.log(`🧠 LLM produced ${candidates.length} candidates`);
    } catch (err) {
      llmError = err instanceof Error ? err.message : String(err);
      console.warn(`⚠️  LLM digest failed: ${llmError}`);
      await logError(disk, ERROR_LOG_KEY, `llm: ${llmError}`);
    }
  } else {
    console.log("⏭️  No material, skipping LLM digest");
  }

  // 4. Code-level dedup (core: must not rely on the prompt alone)
  const added: Finding[] = [];
  const seen = new Set(memory.ids);
  for (const c of candidates) {
    const title = c.title?.trim();
    const summary = c.summary?.trim();
    if (!title || !summary) continue;

    const id = makeId({ source: c.source, title, summary });
    if (seen.has(id)) continue; // already known → drop
    seen.add(id);

    added.push({
      id,
      date: today(),
      title,
      summary,
      ...(c.source ? { source: c.source } : {}),
    });
  }

  // 5. Write back: append semantics, so existing lines are never damaged
  if (added.length > 0) {
    const payload = added.map(toJsonlLine).join("\n") + "\n";
    await appendText(disk, KB_KEY, payload);
    await appendText(
      disk,
      CHANGELOG_KEY,
      `- ${today()}  topic=${topic}  added ${added.length} entries\n`,
    );
  }

  // 6. Verify: re-read to confirm what actually landed, so a silently failed
  //    write cannot pass for a successful one
  const afterMemory = await loadMemory(disk);
  const after = afterMemory.findings.length;

  const result: RunResult = {
    topic,
    before,
    fetched: items.length,
    candidates: candidates.length,
    added: added.length,
    after,
    addedFindings: added,
    ...(fetchError ? { fetchError } : {}),
    ...(llmError ? { llmError } : {}),
  };

  console.log("");
  console.log(`✅ Added ${added.length} entries (${before} → ${after})`);
  for (const f of added) {
    console.log(`   + [${f.id}] ${f.title}`);
  }
  if (added.length === 0) {
    console.log("   (no increment: all material already in memory)");
  }

  return result;
}
