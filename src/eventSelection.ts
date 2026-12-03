import { z } from "zod";
import { config } from "./config.js";
import { mergeDuplicateClusters } from "./eventDedup.js";
import { chatCompletionJson, type ChatJsonResult } from "./openai.js";
import {
  CATEGORY_KEYS,
  type CategoryKey,
  type EventCluster,
  type NewsItem,
  type RankedEvent,
} from "./types.js";
import {
  callTelemetry,
  errorMessage,
  rawPreview,
  type AiCallTelemetry,
  type TelemetryCandidate,
} from "./telemetry.js";

const MAX_CANDIDATES = 80;

const ClusterSchema = z.object({
  representative: z.number().int(),
  members: z.array(z.number().int()).min(1),
  score: z.number().min(0).max(100),
  category: z.enum(CATEGORY_KEYS),
  rationale: z.string(),
});

const ClustersResponseSchema = z.object({
  clusters: z.array(ClusterSchema).min(1),
});

export type RawEventCluster = z.infer<typeof ClusterSchema>;

export type EventSelectionResult = {
  events: RankedEvent[];
  clusters: EventCluster[];
  candidates: TelemetryCandidate[];
  calls: AiCallTelemetry[];
};

const responseFormat = {
  type: "json_schema" as const,
  json_schema: {
    name: "event_clusters",
    strict: true,
    schema: {
      type: "object",
      additionalProperties: false,
      required: ["clusters"],
      properties: {
        clusters: {
          type: "array",
          minItems: 1,
          items: {
            type: "object",
            additionalProperties: false,
            required: ["representative", "members", "score", "category", "rationale"],
            properties: {
              representative: { type: "integer" },
              members: {
                type: "array",
                minItems: 1,
                items: { type: "integer" },
              },
              score: { type: "number", minimum: 0, maximum: 100 },
              category: { type: "string", enum: [...CATEGORY_KEYS] },
              rationale: { type: "string" },
            },
          },
        },
      },
    },
  },
};

function buildPrompt(items: NewsItem[], limit: number): string {
  const catalog = items.map((item, index) => ({
    index: index + 1,
    title: item.title,
    source: item.source,
    summary: item.summary.slice(0, 450),
    publishedAt: item.publishedAt?.toISOString() ?? null,
  }));

  return `Select up to ${limit} distinct events worth covering in a world news digest.

Rules:
- Prefer events with broad public impact. Return fewer events when the remaining material is routine, narrowly local, or repeats known developments.
- Use only catalog indices and list each selected index at most once. Leave unselected material out of the response.
- Articles are the same event when they cover the same incident or decision, even across outlets/formats (article, video, live update, explainer, death-toll update).
- Group coverage of each selected event in "members" and choose the clearest article from those members as "representative".
- Score each event 0..100 for global public importance. Use high scores for major conflicts, geopolitics, disasters, broad economic impact, science/health breakthroughs, and landmark law/policy.
- category must be one of: ${CATEGORY_KEYS.join(", ")}.
- rationale is a brief editorial reason for including the event, in up to 12 words.

Catalog:
${JSON.stringify(catalog)}`;
}

/** Keep model-provided clusters with valid, unique members. */
export function repairClusters(
  raw: RawEventCluster[],
  candidateCount: number,
): EventCluster[] {
  const assigned = new Set<number>();
  const clusters: EventCluster[] = [];

  for (const cluster of raw) {
    const validMembers = [...new Set(cluster.members)]
      .filter((index) => index >= 1 && index <= candidateCount && !assigned.has(index));
    if (validMembers.length < 1) continue;

    const representativeIndex = validMembers.includes(cluster.representative)
      ? cluster.representative
      : validMembers[0]!;

    for (const index of validMembers) assigned.add(index);
    clusters.push({
      representativeIndex,
      memberIndices: validMembers,
      score: cluster.score,
      category: cluster.category as CategoryKey,
      rationale: cluster.rationale.trim(),
      ...(representativeIndex !== cluster.representative ? { repaired: true } : {}),
    });
  }

  return clusters;
}

function compareClusters(a: EventCluster, b: EventCluster): number {
  return b.score - a.score || a.representativeIndex - b.representativeIndex;
}

export function rankClusters(
  clusters: EventCluster[],
  candidates: NewsItem[],
  limit: number,
): RankedEvent[] {
  return [...clusters]
    .sort(compareClusters)
    .slice(0, limit)
    .map((cluster, index) => ({
      ...cluster,
      rank: index + 1,
      representative: candidates[cluster.representativeIndex - 1]!,
      members: cluster.memberIndices
        .map((memberIndex) => candidates[memberIndex - 1])
        .filter((item): item is NewsItem => Boolean(item)),
    }));
}

export async function selectEvents(items: NewsItem[]): Promise<EventSelectionResult> {
  const candidateItems = items.slice(0, MAX_CANDIDATES);
  const limit = Math.min(config.miniAppTopN, candidateItems.length);
  const candidates = candidateItems.map((item, index) => ({
    index: index + 1,
    title: item.title,
    source: item.source,
    link: item.link,
  }));
  const calls: AiCallTelemetry[] = [];

  let lastError: unknown;
  for (let attempt = 1; attempt <= 2; attempt++) {
    let content = "";
    let result: ChatJsonResult | undefined;
    try {
      result = await chatCompletionJson({
        model: config.openaiModel,
        temperature: 0.2,
        max_completion_tokens: 8_000,
        response_format: responseFormat,
        messages: [
          {
            role: "system",
            content:
              "You are a news editor selecting and ranking distinct events for a world news digest. Return only the requested JSON using indices from the catalog.",
          },
          { role: "user", content: buildPrompt(candidateItems, limit) },
        ],
      });
      content = result.content;
      const parsed = ClustersResponseSchema.parse(JSON.parse(content));
      const rankedClusters = repairClusters(parsed.clusters, candidateItems.length).sort(compareClusters);
      const clusters = mergeDuplicateClusters(rankedClusters, candidateItems);
      if (clusters.length === 0) {
        throw new Error("Clustering response contained no usable event clusters");
      }
      const events = rankClusters(clusters, candidateItems, limit);

      calls.push(
        callTelemetry("cluster", attempt, result, {
          returnedCount: parsed.clusters.length,
          acceptedCount: events.length,
        }),
      );
      return { events, clusters, candidates, calls };
    } catch (error) {
      lastError = error;
      calls.push(
        result
          ? {
              ...callTelemetry("cluster", attempt, result),
              ok: false,
              error: errorMessage(error),
              ...(content ? { rawPreview: rawPreview(content) } : {}),
            }
          : {
              stage: "cluster",
              attempt,
              ok: false,
              error: errorMessage(error),
              ...(content ? { rawPreview: rawPreview(content) } : {}),
            },
      );
      console.warn(`[cluster] attempt ${attempt}/2 failed:`, error);
    }
  }

  throw lastError instanceof Error
    ? lastError
    : new Error("Failed to cluster news events");
}
