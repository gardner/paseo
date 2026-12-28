import type { AgentManager } from "../../agent/agent-manager.js";
import type { Excerpt } from "./planner.js";

export function redact(text: string): string {
  return text
    .replace(
      /-----BEGIN [^-]*PRIVATE KEY-----[\s\S]*?(?:-----END [^-]*PRIVATE KEY-----|$)/g,
      "[redacted]",
    )
    .replace(/\b(?:sk-|gh[pousr]_|github_pat_|Bearer\s+)[\w.-]{8,}/gi, "[redacted]")
    .replace(
      /\b([\w-]*(?:password|token|secret|api[_-]?key))["']?\s*[:=]\s*["']?[^\s"',]+/gi,
      "$1=[redacted]",
    );
}

export type ReadPage = AgentManager["fetchTimeline"];
export async function readHistory(
  page: ReadPage,
  agentId: string,
  query: string,
  versions: Map<string, string>,
): Promise<Excerpt[]> {
  const data = await page(agentId, { direction: "tail", limit: query ? 500 : 100 });
  const version = JSON.stringify([data.epoch, data.retirementCount]);
  if (versions.has(agentId) && versions.get(agentId) !== version)
    throw new Error("History changed");
  versions.set(agentId, version);
  const result: Excerpt[] = [];
  let remaining = 10000;
  const needle = query.toLowerCase();
  for (const row of data.rows.toReversed()) {
    const item = row.item;
    if (item.type !== "assistant_message" && item.type !== "user_message") continue;
    const index = item.text.toLowerCase().indexOf(needle);
    if (index < 0) continue;
    const length = Math.min(remaining, 2000);
    const start = needle ? Math.max(0, index - 500) : Math.max(0, item.text.length - length);
    const text = redact(item.text).slice(start, start + length);
    if (!text) continue;
    result.unshift({
      role: item.type === "user_message" ? "user" : "assistant",
      text,
      timestamp: row.timestamp,
      seq: row.seqEnd,
    });
    remaining -= text.length;
    if (remaining <= 0 || result.length === (needle ? 5 : 12)) break;
  }
  return result;
}
export async function verifyHistory(page: ReadPage, versions: Map<string, string>) {
  for (const [agentId, version] of versions) {
    const { epoch, retirementCount } = await page(agentId, { direction: "tail", limit: 1 });
    if (JSON.stringify([epoch, retirementCount]) !== version) throw new Error("History changed");
  }
}
