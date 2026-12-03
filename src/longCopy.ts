import { z } from "zod";
import { config } from "./config.js";
import { chatCompletionJson, type ChatJsonResult } from "./openai.js";
import type { BilingualStory, RankedEvent } from "./types.js";
import {
  callTelemetry,
  errorMessage,
  rawPreview,
  type AiCallTelemetry,
} from "./telemetry.js";

const LONG_BRIEFING_LIMIT = 10;

type BriefingTarget = {
  id: number;
  story: BilingualStory;
  event: RankedEvent;
};

const LongCopySchema = z.object({
  id: z.number().int(),
  long_ru: z.string(),
  long_en: z.string(),
});

const LongResponseSchema = z.object({
  stories: z.array(LongCopySchema),
});

const responseFormat = {
  type: "json_schema" as const,
  json_schema: {
    name: "long_news_copy",
    strict: true,
    schema: {
      type: "object",
      additionalProperties: false,
      required: ["stories"],
      properties: {
        stories: {
          type: "array",
          items: {
            type: "object",
            additionalProperties: false,
            required: ["id", "long_ru", "long_en"],
            properties: {
              id: { type: "integer" },
              long_ru: { type: "string" },
              long_en: { type: "string" },
            },
          },
        },
      },
    },
  },
};

function buildPrompt(targets: BriefingTarget[]): string {
  const payload = targets.map(({ id, story, event }) => ({
    id,
    source: event.representative.source,
    title: story.title.en,
    short_ru: story.summary.ru,
    short_en: story.summary.en,
    rssSummary: event.representative.summary,
    relatedHeadlines: event.members
      .filter((item) => item.link !== event.representative.link)
      .slice(0, 4)
      .map((item) => item.title),
  }));

  return `Write a longer bilingual briefing for each news event below. This is an editorial paraphrase / brief, NOT a full reprint of any article.

Rules:
- Return exactly one object for each input id; preserve ids.
- long_ru and long_en: 3–5 short paragraphs separated by blank lines (\\n\\n). Same facts in both languages.
- Use only supplied facts (short summaries, RSS snippet, related headlines). Do not invent quotes, numbers, or outcomes.
- No links, hashtags, or source names inside the body (source is shown separately).
- Keep a calm factual tone.

Events:
${JSON.stringify(payload)}`;
}

async function requestLongBodies(
  targets: BriefingTarget[],
  calls: AiCallTelemetry[],
): Promise<Map<number, { long_ru: string; long_en: string }>> {
  const accepted = new Map<number, { long_ru: string; long_en: string }>();
  let content = "";
  let result: ChatJsonResult | undefined;

  try {
    result = await chatCompletionJson({
      model: config.openaiModel,
      temperature: 0.3,
      max_completion_tokens: 6_000,
      response_format: responseFormat,
      messages: [
        {
          role: "system",
          content:
            "You write concise bilingual news briefings. Return only the requested JSON. Never omit an input id.",
        },
        { role: "user", content: buildPrompt(targets) },
      ],
    });
    content = result.content;
    const parsed = LongResponseSchema.parse(JSON.parse(content));
    const allowedIds = new Set(targets.map(({ id }) => id));

    for (const row of parsed.stories) {
      if (!allowedIds.has(row.id) || !row.long_ru?.trim() || !row.long_en?.trim()) continue;
      accepted.set(row.id, { long_ru: row.long_ru.trim(), long_en: row.long_en.trim() });
    }

    calls.push(
      callTelemetry("longCopy", 1, result, {
        returnedCount: parsed.stories.length,
        acceptedCount: accepted.size,
      }),
    );
  } catch (error) {
    calls.push(
      result
        ? {
              ...callTelemetry("longCopy", 1, result),
            ok: false,
            error: errorMessage(error),
            ...(content ? { rawPreview: rawPreview(content) } : {}),
          }
        : {
            stage: "longCopy",
              attempt: 1,
            ok: false,
            error: errorMessage(error),
            ...(content ? { rawPreview: rawPreview(content) } : {}),
          },
    );
    console.warn("[longCopy] request failed:", error);
  }

  return accepted;
}

/** Generate long briefings for the first ten published stories. */
export async function attachLongBodies(
  stories: BilingualStory[],
  events: RankedEvent[],
): Promise<{ stories: BilingualStory[]; calls: AiCallTelemetry[] }> {
  const eventByLink = new Map(events.map((event) => [event.representative.link, event]));
  const targets = stories.slice(0, LONG_BRIEFING_LIMIT).flatMap((story, id) => {
    const event = eventByLink.get(story.link);
    return event ? [{ id, story, event }] : [];
  });
  if (targets.length === 0) return { stories, calls: [] };

  const calls: AiCallTelemetry[] = [];
  const copies = await requestLongBodies(targets, calls);
  const enriched = stories.map((story, index) => {
    const copy = copies.get(index);
    if (!copy) return story;
    return {
      ...story,
      longBody: { ru: copy.long_ru, en: copy.long_en },
    };
  });

  console.log(`[longCopy] attached longBody to ${copies.size}/${targets.length} stories`);
  return { stories: enriched, calls };
}
