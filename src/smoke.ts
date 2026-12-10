import * as archil from "disk";
import { generateText } from "ai";
import { KB_KEY } from "./knowledge.js";
import { resolveModel } from "./pipeline.js";

/**
 * Smoke check: one command verifying "disk reachable + LLM reachable".
 *
 * Probes only — it never writes to the knowledge base and never touches the
 * changelog, so it is safe to run repeatedly.
 */
async function main() {
  const checks: { name: string; ok: boolean; detail: string }[] = [];

  // 1. Environment variables
  const diskId = process.env.DISK_ID;
  const hasKey = Boolean(process.env.ARCHIL_API_KEY);
  const hasLlmKey = Boolean(process.env.DEEPSEEK_API_KEY);
  checks.push({
    name: "env",
    ok: Boolean(diskId && hasKey && hasLlmKey),
    detail:
      `DISK_ID=${diskId ?? "not set"}  ARCHIL_API_KEY=${hasKey ? "set" : "not set"}` +
      `  DEEPSEEK_API_KEY=${hasLlmKey ? "set" : "not set"}`,
  });
  if (!diskId || !hasKey || !hasLlmKey) {
    report(checks);
    return;
  }

  // 2. Disk reachable
  let disk: archil.Disk;
  try {
    disk = await archil.getDisk(diskId);
    checks.push({
      name: "disk",
      ok: true,
      detail: `${disk.name} (${disk.id}) status ${disk.status} region ${disk.region}`,
    });
  } catch (err) {
    checks.push({
      name: "disk",
      ok: false,
      detail: err instanceof Error ? err.message : String(err),
    });
    report(checks);
    return;
  }

  // 3. Disk readable
  try {
    const bytes = await disk.getObject(KB_KEY).then(
      (b) => b.byteLength,
      () => -1,
    );
    checks.push({
      name: "kb readable",
      ok: true,
      detail: bytes < 0 ? `${KB_KEY} does not exist yet (first run will create it)` : `${KB_KEY} ${bytes} bytes`,
    });
  } catch (err) {
    checks.push({
      name: "kb readable",
      ok: false,
      detail: err instanceof Error ? err.message : String(err),
    });
  }

  // 4. serverless exec available
  try {
    const res = await disk.exec("echo chronicle-ok");
    checks.push({
      name: "serverless exec",
      ok: res.exitCode === 0,
      detail: `exit=${res.exitCode} stdout=${res.stdout.trim() || "(empty)"}`,
    });
  } catch (err) {
    checks.push({
      name: "serverless exec",
      ok: false,
      detail: err instanceof Error ? err.message : String(err),
    });
  }

  // 5. LLM reachable
  try {
    const { text } = await generateText({
      model: resolveModel(),
      prompt: "Reply with exactly one word: reachable",
    });
    checks.push({
      name: "llm",
      ok: true,
      detail: `response "${text.trim().slice(0, 20)}"`,
    });
  } catch (err) {
    checks.push({
      name: "llm",
      ok: false,
      detail: err instanceof Error ? err.message : String(err),
    });
  }

  report(checks);
}

function report(checks: { name: string; ok: boolean; detail: string }[]) {
  console.log("—— Chronicle smoke check ——");
  for (const c of checks) {
    console.log(`${c.ok ? "✅" : "❌"} ${c.name.padEnd(16)} ${c.detail}`);
  }
  const failed = checks.filter((c) => !c.ok);
  console.log("");
  if (failed.length > 0) {
    console.log(`❌ ${failed.length} check(s) failed`);
    process.exitCode = 1;
  } else {
    console.log("✅ All checks passed — ready for npm start");
  }
}

main().catch((err) => {
  console.error("❌ Smoke check crashed:", err instanceof Error ? err.message : err);
  process.exitCode = 1;
});
