import {
  searchScoutRecords,
  type ScoutRecordSearchHit,
  type ScoutRecordSearchResult,
} from "@openscout/runtime/storage";
import { printable } from "./printable.ts";

export const RECORD_SEARCH_HELP = `
Records (asks, replies, operator decisions, flights, shows):
  scout search query <text> --source records [--limit N] [--hours N | --days N]

  Reads this machine's Scout records in place, newest first. Nothing is indexed
  or copied, so there is no warm-up. Each hit points back to its record.

  scout search query "rollout door" --source records --days 7
`;

/** Read-only text search over this instance's Scout records. */
export function queryLocalRecords(
  q: string,
  { limit, windowHours }: { limit?: number; windowHours?: number } = {},
): ScoutRecordSearchResult {
  return searchScoutRecords(q, {
    limit,
    sinceMs: windowHours == null ? undefined : Date.now() - windowHours * 60 * 60 * 1000,
  });
}

function formatRecordHit(hit: ScoutRecordSearchHit, index: number): string {
  const pointers = [
    hit.conversationId && `conversation=${hit.conversationId}`,
    hit.flightId && `flight=${hit.flightId}`,
    hit.invocationId && hit.invocationId !== hit.id && `invocation=${hit.invocationId}`,
    hit.workId && `work=${hit.workId}`,
  ].filter(Boolean);
  const date = new Date(hit.at);
  const time = Number.isFinite(date.getTime()) ? date.toISOString() : "unknown time";
  const lines = [
    `${index + 1}. ${hit.kind} ${hit.id}  ${time}${hit.actor ? `  ${hit.actor}` : ""}`,
    `   ${hit.snippet}`,
  ];
  if (pointers.length > 0) lines.push(`   ${pointers.join(" ")}`);
  return lines.map(printable).join("\n");
}

export function formatRecordSearch(result: ScoutRecordSearchResult): string {
  const header = `${result.hitCount} record hit(s) for ${printable(JSON.stringify(result.q))}`;
  if (result.store === "missing") return `${header}\n\nThis Scout instance has no record store yet.`;
  if (result.hits.length === 0) return `${header}\n\nNo matching records. Try different terms or a wider window.`;
  return [header, "", ...result.hits.map(formatRecordHit)].join("\n");
}
