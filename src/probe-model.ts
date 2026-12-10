import { generateText, isStepCount, Output, tool } from "ai";
import { z } from "zod";
import { DEFAULT_MODEL, resolveModel } from "./pipeline.js";

/**
 * Model probe.
 *
 * Isolates the LLM question from the Archil question: it needs only
 * `DEEPSEEK_API_KEY`, no disk and no Archil credentials. It checks the exact
 * capabilities `digest()` in pipeline.ts depends on, because a model can
 * support each one individually and still fail when they are combined.
 *
 * Usage: npm run probe:model
 */

const modelId = process.env.CHRONICLE_MODEL ?? DEFAULT_MODEL;

const checks: { name: string; ok: boolean; detail: string }[] = [];

function record(name: string, ok: boolean, detail: string) {
  checks.push({ name, ok, detail });
  console.log(`${ok ? "✅" : "❌"} ${name.padEnd(26)} ${detail}`);
}

/** Stand-in for the read-only disk tools digest() passes to the model. */
const lookupTool = tool({
  description: "Look up the current release version of a project",
  inputSchema: z.object({ project: z.string() }),
  execute: async ({ project }) => ({ project, version: "4.1.0" }),
});

async function main() {
  console.log("—— Chronicle model probe ——");
  console.log(`model: ${modelId}\n`);

  if (!process.env.DEEPSEEK_API_KEY) {
    console.error("Missing environment variable DEEPSEEK_API_KEY");
    process.exitCode = 1;
    return;
  }

  const model = resolveModel();

  // 1. Reachable
  try {
    const { text } = await generateText({
      model,
      prompt: "Reply with exactly one word: reachable",
    });
    record("reachable", true, `response "${text.trim().slice(0, 30)}"`);
  } catch (err) {
    record("reachable", false, err instanceof Error ? err.message : String(err));
  }

  // 2. Tool calling
  try {
    const result = await generateText({
      model,
      prompt: "Use the lookup tool to find the version of the project named chronicle.",
      tools: { lookup: lookupTool },
      stopWhen: isStepCount(5),
    });
    const called = result.steps.some((s) => s.toolCalls.length > 0);
    record(
      "tool calling",
      called,
      called ? `${result.steps.flatMap((s) => s.toolCalls).length} call(s)` : "model never called the tool",
    );
  } catch (err) {
    record("tool calling", false, err instanceof Error ? err.message : String(err));
  }

  // 3. Structured output on its own
  try {
    const { output } = await generateText({
      model,
      prompt: "Report one fact about the MoonBit language.",
      output: Output.object({
        schema: z.object({ title: z.string(), summary: z.string() }),
      }),
    });
    record("structured output", true, `title "${output.title.slice(0, 30)}"`);
  } catch (err) {
    record("structured output", false, err instanceof Error ? err.message : String(err));
  }

  // 4. Tools + structured output together — the exact shape digest() uses
  try {
    const { output } = await generateText({
      model,
      prompt:
        "Use the lookup tool to find the version of the project named chronicle, " +
        "then report what you found as a finding.",
      tools: { lookup: lookupTool },
      output: Output.object({
        schema: z.object({
          findings: z.array(
            z.object({
              title: z.string(),
              summary: z.string(),
              source: z.string(),
            }),
          ),
        }),
      }),
      stopWhen: isStepCount(12),
    });
    const n = output.findings.length;
    const first = output.findings[0];
    record(
      "tools + structured output",
      n > 0,
      first ? `${n} finding(s): "${first.title.slice(0, 30)}"` : "empty findings array",
    );
  } catch (err) {
    record(
      "tools + structured output",
      false,
      err instanceof Error ? err.message : String(err),
    );
  }

  const failed = checks.filter((c) => !c.ok);
  console.log("");
  if (failed.length > 0) {
    console.log(`❌ ${failed.length} check(s) failed — digest() will not work with this model`);
    process.exitCode = 1;
  } else {
    console.log("✅ all passed — this model can drive digest()");
  }
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
