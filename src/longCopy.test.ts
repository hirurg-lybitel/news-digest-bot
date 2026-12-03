import assert from "node:assert/strict";
import test from "node:test";
import { config } from "./config.js";
import { attachLongBodies } from "./longCopy.js";
import type { BilingualStory, NewsItem, RankedEvent } from "./types.js";

test("requests one batch for the first ten published stories and preserves the remaining summaries and links", async (t) => {
  t.mock.method(config, "useOpenAiProxy", () => true);
  t.mock.method(config, "openaiApiKey", () => "test");
  t.mock.method(config, "openaiSecurityKey", () => "test");

  const stories: BilingualStory[] = Array.from({ length: 12 }, (_, index) => ({
    link: `https://example.com/${index}`,
    source: "Test",
    title: { ru: `Заголовок ${index}`, en: `Headline ${index}` },
    summary: { ru: `Резюме ${index}`, en: `Summary ${index}` },
    category: { ru: "Мир", en: "World" },
  }));
  const events: RankedEvent[] = stories.map((story, index) => {
    const representative: NewsItem = {
      id: String(index),
      link: story.link,
      source: story.source,
      title: story.title.en,
      summary: story.summary.en,
      publishedAt: null,
    };
    return {
      rank: index + 1,
      representativeIndex: index + 1,
      memberIndices: [index + 1],
      score: 100 - index,
      category: "world",
      rationale: "Test story.",
      representative,
      members: [representative],
    };
  });
  const fetchMock = t.mock.method(
    globalThis,
    "fetch",
    async (_input: string | URL | Request, options?: RequestInit) => {
      const request = JSON.parse(String(options?.body)) as {
        messages: { role: string; content: string }[];
      };
      const prompt = request.messages.find(message => message.role === "user")!.content;
      const targets = JSON.parse(prompt.split("\nEvents:\n")[1]!) as { id: number; title: string }[];
      const copies = [...targets, { id: 10, title: "Out-of-batch response" }].map(({ id, title }) => ({
        id,
        long_ru: `Обзор для ${id}`,
        long_en: `Briefing for ${title}`,
      }));
      return Response.json({
        choices: [{ message: { content: JSON.stringify({ stories: copies }) } }],
      });
    },
  );

  const result = await attachLongBodies(stories, events);
  assert.equal(fetchMock.mock.callCount(), 1);
  assert.equal(result.calls[0]?.acceptedCount, 10);
  assert.deepEqual(result.stories.slice(0, 10).map(story => story.longBody?.en),
    stories.slice(0, 10).map(story => `Briefing for ${story.title.en}`));
  assert.deepEqual(result.stories.slice(10), stories.slice(10));
});
