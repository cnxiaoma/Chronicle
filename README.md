# Chronicle

**A research agent that remembers what it found last time.**

Chronicle keeps its knowledge base on a persistent [Archil](https://archil.com) disk. Every run
reads what is already there, fetches fresh material, adds only what is genuinely new, and writes
the increment back. Run it again and again and the knowledge compounds — the second run does not
rediscover what the first one already knew.

Built for the **Archil Holiday Hackathon** (Dec 3–14, 2026).

---

## Table of contents

- [Why this exists](#why-this-exists)
- [How it works](#how-it-works)
- [Architecture](#architecture)
- [The memory model](#the-memory-model)
- [Project layout](#project-layout)
- [Setup](#setup)
- [Running](#running)
- [Testing](#testing)
- [Design decisions worth knowing](#design-decisions-worth-knowing)
- [Troubleshooting](#troubleshooting)
- [Known limitations](#known-limitations)
- [License](#license)

---

## Why this exists

Most agents are stateless: every run starts from zero. To make an agent genuinely improve with
use, it needs a memory that survives between invocations — not a context window, not a cache, but
durable state it can read and extend.

Chronicle uses Archil's persistent disk as that memory. The disk is not decoration bolted onto an
otherwise ordinary agent; it *is* the agent's memory, and the sandbox is where untrusted fetching
and processing happen.

| Archil capability | How Chronicle uses it |
| --- | --- |
| Persistent disk (files survive between calls) | The knowledge base itself |
| Serverless tool calls (`disk.exec()`) | One-shot data fetching — runs, returns, vanishes |
| AI SDK integration (`createDiskTools`) | Read-only filesystem tools for the LLM |
| Sandbox isolation | Executes generated shell commands with a restricted egress policy |

---

## How it works

Each run executes six steps:

```
1. Read memory      Load notes/knowledge.jsonl, build the set of known ids
        ↓
2. Fetch            disk.exec() runs curl against the GitHub Search API
        ↓
3. Digest           LLM summarises raw material into structured findings
        ↓
4. Deduplicate      Code derives a stable id per finding and drops known ones
        ↓
5. Append           New findings are appended to the KB + changelog
        ↓
6. Verify           Re-read the KB to confirm what actually landed on disk
```

Steps 4 and 5 are the heart of the project. **The LLM never writes to the knowledge base** —
deduplication and appending are done in code, so idempotency does not depend on the model
behaving well. See [Design decisions](#design-decisions-worth-knowing).

---

## Architecture

```
┌──────────────────────────────────────────────┐
│           CLI entry (src/index.ts)           │
│        npm start -- --topic="..."            │
├──────────────────────────────────────────────┤
│         Orchestration (src/pipeline.ts)      │
│  read → fetch → digest → dedupe → append     │
├──────────────┬────────────────┬──────────────┤
│  Sources     │  Agent         │  Storage     │
│  sources.ts  │  ai-sdk +      │  diskio.ts   │
│              │  createDisk    │  knowledge.ts│
│              │  Tools         │              │
├──────────────┴────────────────┴──────────────┤
│      Archil platform (Disk + exec sandbox)   │
└──────────────────────────────────────────────┘
```

### Module responsibilities

| Module | Responsibility |
| --- | --- |
| `src/index.ts` | CLI entry; parses `--topic=`, prints a run summary |
| `src/pipeline.ts` | Orchestrates the six steps; owns LLM digesting and code-level dedup |
| `src/knowledge.ts` | Types, path constants, stable id derivation, JSONL parsing, chunking |
| `src/diskio.ts` | Disk I/O wrappers: `readText`, `appendText`, `logError` |
| `src/sources.ts` | Fetches from the GitHub Search API via a serverless `disk.exec()` |
| `src/smoke.ts` | Reachability checks — disk and LLM — without writing anything |

### What the LLM is allowed to do

The LLM receives only **read-only** filesystem tools:

```ts
const allTools = createDiskTools(disk);
const tools = {
  read_file: allTools.read_file,
  list_files: allTools.list_files,
  grep: allTools.grep,
};
```

This lets it inspect existing memory to judge what counts as new, while making it structurally
impossible for it to overwrite the knowledge base.

---

## The memory model

### Storage format

JSONL — one JSON object per line. It appends naturally, dedupes trivially, and streams without
loading everything into memory.

| File | Purpose |
| --- | --- |
| `notes/knowledge.jsonl` | The knowledge base |
| `notes/changelog.md` | Append-only log of runs and how much each added |
| `notes/raw.json` | Last raw fetch response (for debugging) |
| `notes/errors.log` | Failures, timestamped |

### Finding schema

| Field | Type | Required | Notes |
| --- | --- | --- | --- |
| `id` | string | yes | Stable, content-derived — the dedup key |
| `date` | string | yes | ISO 8601 date |
| `title` | string | yes | |
| `summary` | string | yes | |
| `source` | string | no | Origin URL |

### Deduplication

`makeId()` derives the id from content, never from the model:

```ts
const basis = f.source?.trim()
  ? `src:${f.source.trim()}`                       // URL first — naturally unique and stable
  : `txt:${f.title.trim()}\n${f.summary.trim()}`;  // fall back to title + summary
return `f_${createHash("sha256").update(basis).digest("hex").slice(0, 16)}`;
```

Same material → same id → dropped on the next run. Because ids are derived rather than generated,
they stay stable across processes, machines, and model versions.

### Two path systems (important)

Archil exposes the disk through two APIs that use **different path conventions**:

| API | Path style | Example |
| --- | --- | --- |
| Object API (`getObject` / `appendObject`) | Relative to disk root, **no leading slash** | `notes/knowledge.jsonl` |
| `disk.exec()` | Absolute; disk is mounted at `/mnt/archil` | `/mnt/archil/notes/raw.json` |

Getting these confused fails quietly — you read an empty KB and conclude there is no history.
`knowledge.ts` keeps the pair in sync via `KB_KEY` and `KB_PATH`.

---

## Project layout

```
chronicle/
├── src/
│   ├── index.ts          # CLI entry
│   ├── pipeline.ts       # Orchestration, LLM digest, dedup
│   ├── knowledge.ts      # Types, paths, makeId, JSONL parsing, chunking
│   ├── diskio.ts         # Disk read/append wrappers
│   ├── sources.ts        # GitHub Search API via serverless exec
│   ├── smoke.ts          # Connectivity checks
│   └── probe-model.ts    # LLM capability probe (no Archil needed)
├── test/
│   ├── logic.test.ts     # Pure logic: ids, parsing, idempotency, chunking (13 checks)
│   └── pipeline.e2e.ts   # End-to-end loop against an in-memory disk (11 checks)
├── .env.example
├── .gitignore
├── package.json
├── tsconfig.json
├── LICENSE
└── README.md
```

---

## Setup

### Prerequisites

- **Node.js 22.19 or later** (`disk` requires it). Verified on v22.23.4.
- An Archil account with an API key and a disk
- A DeepSeek API key

### 1. Install dependencies

```bash
npm install
```

### 2. Configure credentials

```bash
cp .env.example .env
```

Then fill in `.env`:

| Variable | Required | Description |
| --- | --- | --- |
| `ARCHIL_API_KEY` | yes | Archil API key |
| `ARCHIL_REGION` | yes | e.g. `aws-us-east-1` |
| `DISK_ID` | yes | ID of the disk holding the knowledge base (e.g. `dsk-...`) |
| `DEEPSEEK_API_KEY` | yes | DeepSeek API key, used for LLM digesting |
| `CHRONICLE_MODEL` | no | Override the default model (default: `deepseek-flash`) |

`.env` is loaded automatically — the `start` and `smoke` scripts pass
`--env-file-if-exists=.env` to `tsx`. Exporting variables in your shell works too and takes
precedence.

### 3. Verify connectivity

```bash
npm run smoke
```

This checks that the disk is reachable, the knowledge base is readable, serverless `exec` works,
and the LLM responds. It writes nothing, so it is safe to run repeatedly.

```
—— Chronicle smoke check ——
✅ env              DISK_ID=dsk-...  ARCHIL_API_KEY=set  DEEPSEEK_API_KEY=set
✅ disk             my-disk (dsk-...) status ready region aws-us-east-1
✅ kb readable      notes/knowledge.jsonl 4096 bytes
✅ serverless exec  exit=0 stdout=chronicle-ok
✅ llm              response "reachable"

✅ All checks passed — ready for npm start
```

Exit code is `1` if any check fails.

---

## Running

```bash
npm start
```

Or with a topic:

```bash
npm start -- --topic="MoonBit ecosystem"
```

If `--topic` is omitted it defaults to `MoonBit ecosystem`.

### Example output

First run — everything is new:

```
🚀 Chronicle starting, topic: MoonBit ecosystem

📖 Existing memory: 0 entries (0 ids)
🌐 Fetched 20 items
🧠 LLM produced 8 candidates

✅ Added 8 entries (0 → 8)
   + [f_3a91c0e4b2d7f8a1] moonbitlang/core
   + [f_7c2e5b90a4d1e6f3] moonbitlang/wasm
   ...

—— Run summary ——
Topic       MoonBit ecosystem
Fetched     20 items
Candidates  8 items
Added       8 entries
Knowledge   0 → 8 entries
```

Second run — nothing new to add:

```
📖 Existing memory: 8 entries (8 ids)
🌐 Fetched 20 items
🧠 LLM produced 6 candidates

✅ Added 0 entries (8 → 8)
   (no increment: all material already in memory)
```

**This contrast is the point of the project** — it is the most direct evidence that memory
persists across independent invocations.

### Failure behaviour

| Failure | Behaviour |
| --- | --- |
| Data source unreachable | Logged to `notes/errors.log`, run continues |
| LLM call fails | Logged, run continues with zero additions |
| Knowledge base missing | Treated as an empty KB (first run) |
| Corrupt JSONL line | Skipped; remaining records unaffected |
| Missing `DISK_ID` / `ARCHIL_API_KEY` | Clear error, exit code `1` |
| Append interrupted | Append semantics mean existing lines stay intact |

Because fetch and LLM failures are non-fatal, a bad day at the data source never corrupts what
was already learned.

---

## Testing

### Offline tests — no credentials needed

```bash
npm test
```

Runs 24 checks across two files. Both are fully offline: no Archil disk, no LLM, no network.

**`test/logic.test.ts` — 13 checks** covering pure logic:

- id stability: same URL → same id; different URL → different id; fallback to title+summary
- parsing tolerance: empty KB, corrupt lines skipped without losing valid records
- idempotency: a second identical run adds nothing
- incremental append: existing lines remain an untouched prefix
- chunking: oversized payloads split, rejoin exactly, and never split a multi-byte character

**`test/pipeline.e2e.ts` — 11 checks** covering the closed loop against an in-memory disk that
mirrors the Archil object API:

- `readText` returns `null` for a missing file; `appendText` creates then appends (never overwrites)
- oversized writes chunk correctly
- first run writes all candidates; second run adds zero; a third run with new material adds exactly one
- five consecutive runs leave the record count constant with no duplicate ids

### Type checking

```bash
npm run typecheck
```

Runs `tsc --noEmit` over `src/` and `test/` with `strict`, `noUncheckedIndexedAccess`, and
`verbatimModuleSyntax` enabled. Currently clean.

### Model probe — DeepSeek key only

```bash
npm run probe:model
```

Verifies the LLM layer without touching Archil: no disk, no `ARCHIL_API_KEY`, no `DISK_ID` — only
`DEEPSEEK_API_KEY`. It checks the four capabilities `digest()` depends on, because a model can
support each one alone and still fail when they are combined:

```
—— Chronicle model probe ——
model: deepseek-flash

✅ reachable                  response "reachable"
✅ tool calling               1 call(s)
✅ structured output          title "MoonBit targets WebAssembly"
✅ tools + structured output  1 finding(s): "chronicle current release vers"

✅ all passed — this model can drive digest()
```

Run this after changing `CHRONICLE_MODEL`, or when the digest step fails for reasons that look
like a schema problem rather than a network one.

### Acceptance criteria

| # | Criterion | How to verify |
| --- | --- | --- |
| A1 | Built on Archil (disk + serverless tool calls) | Code review |
| A2 | Public repo + complete README | Link accessible |
| A3 | Public YouTube demo | Link watchable (unlisted is fine) |
| A4 | X post (`@archildata` + `#ArchilHolidayHack`) | Post live |
| A5 | One command runs in a clean environment | Follow Setup, then `npm start` |
| A6 | Second run outputs only the increment | Compare two runs' terminal output |
| A7 | Repeated runs create no duplicates | Inspect JSONL for duplicate ids |

A6 and A7 are covered offline by `npm test`; verify them end-to-end against a real disk by running
`npm start` twice and comparing output.

---

## Design decisions worth knowing

### The LLM does not write to the KB

An earlier design had the model write directly using `createDiskTools`. Inspecting the real
toolset showed why that is unsafe:

```
read_file · write_file · delete_file · list_files · glob · grep · run_bash
```

**`write_file` overwrites. There is no append tool.** A model rewriting the file to add one
entry would destroy every entry before it.

So the model only digests and returns structured findings via `Output.object({ schema })`, while
dedup and append happen in code. This also satisfies a principle worth stating plainly:
*deduplication must be enforced in code, not requested in a prompt.* A model that forgets
instruction #1 cannot corrupt the KB.

### Appends are never auto-retried

`appendObject` is not idempotent — retrying a succeeded-but-unacknowledged append duplicates
bytes. The SDK deliberately does not auto-retry it, and neither does `appendText`.

### Appends are chunked at 1 MiB

The server rejects a single append over 1 MiB. `chunkForAppend()` splits on UTF-8 character
boundaries so a multi-byte character is never cut in half.

### Egress is deny-by-default

`disk.exec()` runs a shell command, so network access is restricted to exactly what is needed:

```ts
network: { egress: { default: "deny", allow: ["api.github.com"] } }
```

### Material is trimmed before reaching the LLM

Raw GitHub JSON is tens of kilobytes of mostly irrelevant fields. `sources.ts` reduces each item
to `title`, `url`, `description`, `updatedAt`, `stars`, `language`, `topics` — cheaper, and it
keeps the model focused on what actually changed.

### Every run re-reads the KB

After appending, the pipeline reads the KB back and reports the real count. This catches the
failure mode where a write appears to succeed but nothing landed.

---

## Troubleshooting

**`Missing region: pass region in options or set ARCHIL_REGION`**
`ARCHIL_REGION` is unset. Add it to `.env` (e.g. `aws-us-east-1`).

**`Missing environment variable DISK_ID`**
`.env` was not found or is not filled in. Confirm the file exists at the project root and that
`npm start` is used rather than invoking `tsx` directly. The same message exists for
`ARCHIL_API_KEY`.

**Knowledge base appears empty despite previous runs**
Almost always the path confusion described in [Two path systems](#two-path-systems-important).
Check that object-API keys carry no leading slash.

**LLM errors mentioning the model**
The default is `deepseek-flash`. The DeepSeek API currently exposes `deepseek-flash` and
`deepseek-v4-pro`; the older `deepseek-chat` and `deepseek-reasoner` aliases were retired on
2026-07-24 and no longer resolve. Set `CHRONICLE_MODEL` to switch.

**`fetch failed (exit N)`**
GitHub rate limiting or a network issue. It is recorded in `notes/errors.log` and the run
continues. Unauthenticated GitHub Search allows roughly 10 requests per minute.

---

## Known limitations

- **One data source.** Only the GitHub Search API is wired up. Adding a source means a new
  `fetchLatest` variant; the rest of the pipeline is source-agnostic.
- **Fetch capped at 20 items** per run, to bound LLM context.
- **No concurrency control.** Two runs against the same disk at the same time could interleave
  appends. Run sequentially.
- **Unauthenticated GitHub API**, so rate limits apply.
- **Structured output runs in compatibility mode.** DeepSeek has no native structured output, so
  the AI SDK injects the JSON schema into the system message instead of enforcing it at the API
  level. `npm run probe:model` verifies this end to end — reachable, tool calling, structured
  output, and tools + structured output combined. The pipeline needs a model supporting **both**
  tool calling and structured output, so a model lacking either fails at the digest step.
- **No deletion or editing.** Findings are append-only by design. Correcting a wrong entry means
  editing the JSONL by hand.

---

## Built with

| Package | Version |
| --- | --- |
| `disk` | 1.19.1 |
| `@archildata/ai-sdk` | 0.0.35 |
| `ai` | 7.1.1 |
| `zod` | 4.6.7 |
| `typescript` | 7.0.2 |
| `tsx` | 4.23.15 |

---

## License

Apache License 2.0 — see [LICENSE](./LICENSE).

---

## References

- [Archil](https://archil.com) · [Documentation](https://docs.archil.com)
- [TypeScript SDK](https://docs.archil.com/sdks/typescript) · [Serverless execution](https://docs.archil.com/compute/serverless-execution)
- [AI SDK integration](https://docs.archil.com/integrations/ai-sdk)
- [Vercel AI SDK](https://ai-sdk.dev) — `generateText`, `Output.object`, `stopWhen`
- [Holiday Hackathon](https://archil.com/holiday-hackathon)
