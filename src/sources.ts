import type { Disk } from "disk";
import { RAW_KEY, RAW_PATH, MOUNT_ROOT } from "./knowledge.js";

/** The fields we care about from a GitHub Search API repository item. */
export type RepoItem = {
  full_name?: string;
  html_url?: string;
  description?: string | null;
  updated_at?: string;
  stargazers_count?: number;
  language?: string | null;
  topics?: string[];
};

/**
 * Trimmed material handed to the LLM.
 *
 * Raw JSON runs to tens of kilobytes with mostly irrelevant fields. Pruning
 * locally before prompting saves tokens and keeps the model focused on what
 * actually changed.
 */
export type RawItem = {
  title: string;
  url: string;
  description: string;
  updatedAt: string;
  stars: number;
  language: string;
  topics: string[];
};

/**
 * Domain allowlist for the exec container.
 *
 * exec does not guarantee outbound network access, so the egress policy must be
 * declared explicitly. Least privilege: only api.github.com is permitted — the
 * sandbox runs a constructed shell command and should not have arbitrary egress.
 */
const EGRESS_ALLOW = ["api.github.com"];

/** Cap on items fetched per run, to avoid overloading the LLM context. */
const MAX_ITEMS = 20;

function toRawItem(item: RepoItem): RawItem | null {
  const url = item.html_url?.trim();
  const title = item.full_name?.trim();
  if (!url || !title) return null;
  return {
    title,
    url,
    description: (item.description ?? "").trim(),
    updatedAt: item.updated_at ?? "",
    stars: item.stargazers_count ?? 0,
    language: item.language ?? "",
    topics: (item.topics ?? []).slice(0, 8),
  };
}

/**
 * Fetch from the data source using a serverless tool call.
 *
 * `disk.exec()` runs the command in a throwaway container that is destroyed
 * afterwards — exactly Archil's "pay per call, no resident machine" model, and
 * a natural fit for one-shot fetching.
 *
 * The raw response lands in notes/raw.json: useful for debugging, and it
 * extends the "memory is visible" principle to the input side as well.
 */
export async function fetchLatest(disk: Disk, topic: string): Promise<RawItem[]> {
  const url =
    `https://api.github.com/search/repositories` +
    `?q=${encodeURIComponent(topic)}&sort=updated&order=desc&per_page=${MAX_ITEMS}`;

  // curl writes raw.json inside the mount; -sS keeps errors visible, -f turns HTTP errors into a non-zero exit code
  const command =
    `mkdir -p ${MOUNT_ROOT}/notes && ` +
    `curl -sSf -H 'Accept: application/vnd.github+json' ` +
    `-H 'User-Agent: chronicle-agent' '${url}' -o ${RAW_PATH}`;

  const result = await disk.exec(command, {
    network: { egress: { default: "deny", allow: EGRESS_ALLOW } },
  });

  if (result.exitCode !== 0) {
    throw new Error(
      `fetch failed (exit ${result.exitCode}): ${result.stderr.trim() || result.stdout.trim() || "no output"}`,
    );
  }

  const raw = new TextDecoder().decode(await disk.getObject(RAW_KEY));
  const parsed = JSON.parse(raw) as { items?: RepoItem[] };
  const items = parsed.items ?? [];

  return items.map(toRawItem).filter((x): x is RawItem => x !== null);
}
