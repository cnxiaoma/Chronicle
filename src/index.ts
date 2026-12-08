import { run } from "./pipeline.js";

const DEFAULT_TOPIC = "MoonBit ecosystem";

function parseArg(name: string): string | undefined {
  const prefix = `--${name}=`;
  const hit = process.argv.find((a) => a.startsWith(prefix));
  return hit?.slice(prefix.length).trim() || undefined;
}

async function main() {
  const topic = parseArg("topic") ?? DEFAULT_TOPIC;
  console.log(`🚀 Chronicle starting, topic: ${topic}`);
  console.log("");

  const result = await run(topic);

  console.log("");
  console.log("—— Run summary ——");
  console.log(`Topic       ${result.topic}`);
  console.log(`Fetched     ${result.fetched} items`);
  console.log(`Candidates  ${result.candidates} items`);
  console.log(`Added       ${result.added} entries`);
  console.log(`Knowledge   ${result.before} → ${result.after} entries`);
  if (result.fetchError) console.log(`Source      failed (logged to errors.log)`);
  if (result.llmError) console.log(`LLM         failed (logged to errors.log)`);
}

main().catch((err) => {
  console.error("");
  console.error("❌ Chronicle run failed:", err instanceof Error ? err.message : err);
  process.exitCode = 1;
});
