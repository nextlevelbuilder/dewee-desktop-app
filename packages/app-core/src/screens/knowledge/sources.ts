import type { KnowledgeSourceSample, SourceKind } from "../../features/agents/demo-samples";

export type SourceFilter = "all" | SourceKind;

export const SOURCE_FILTERS: readonly SourceFilter[] = ["all", "policies", "catalog", "room-files", "private"];

/** Reads `?source=`; anything unknown falls back to all sources. */
export function parseSourceFilter(value: string | null): SourceFilter {
  return SOURCE_FILTERS.find((f) => f === value) ?? "all";
}

export function filterSources(sources: readonly KnowledgeSourceSample[], filter: SourceFilter): KnowledgeSourceSample[] {
  return filter === "all" ? [...sources] : sources.filter((s) => s.kind === filter);
}
