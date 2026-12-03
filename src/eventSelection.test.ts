import assert from "node:assert/strict";
import test from "node:test";
import { config } from "./config.js";
import { mergeDuplicateClusters } from "./eventDedup.js";
import {
  rankClusters,
  repairClusters,
  selectEvents,
  type RawEventCluster,
} from "./eventSelection.js";
import { readMoreHref } from "./format.js";
import { generateStories } from "./storyGeneration.js";
import { digestForLocale } from "./summarize.js";
import { summarizeCost, type AiCallTelemetry } from "./telemetry.js";
import type { BilingualDigest, NewsItem } from "./types.js";

function item(index: number): NewsItem {
  return {
    id: String(index),
    title: `Story ${index}`,
    link: `https://example.com/${index}`,
    source: "Test",
    summary: `Summary ${index}`,
    publishedAt: null,
  };
}

function cluster(index: number, score = 90 - index): RawEventCluster {
  return {
    representative: index,
    members: [index],
    score,
    category: "world",
    rationale: "One major event.",
  };
}

test("repairs model clusters without adding omitted candidates", () => {
  const raw: RawEventCluster[] = [
    {
      representative: 1,
      members: [1, 2],
      score: 95,
      category: "disaster",
      rationale: "Two articles cover the same flood.",
    },
    {
      representative: 2,
      members: [2, 3, 5],
      score: 80,
      category: "politics",
      rationale: "Second event.",
    },
  ];

  const clusters = repairClusters(raw, 4);
  assert.deepEqual(
    clusters.map((cluster) => cluster.memberIndices),
    [[1, 2], [3]],
  );
  assert.equal(clusters[1]?.representativeIndex, 3);
  assert.equal(clusters[1]?.repaired, true);

  const ranked = rankClusters(clusters, [item(1), item(2), item(3), item(4)], 30);
  assert.deepEqual(ranked.map((event) => event.representativeIndex), [1, 3]);
  assert.deepEqual(ranked[0]?.memberIndices, [1, 2]);
});

test("limits the ranked list to the 30 highest-scoring model clusters", () => {
  const candidates = Array.from({ length: 31 }, (_, index) => item(index + 1));
  const raw: RawEventCluster[] = candidates.map((_, index) => ({
    representative: index + 1,
    members: [index + 1],
    score: index,
    category: "world",
    rationale: "Model ranked this event.",
  }));
  const ranked = rankClusters(repairClusters(raw, candidates.length), candidates, 30);
  assert.deepEqual(
    ranked.map((event) => event.representativeIndex),
    Array.from({ length: 30 }, (_, index) => 31 - index),
  );
});

test("requests a bounded selection and accepts a short answer in one call", async (t) => {
  t.mock.method(config, "useOpenAiProxy", () => true);
  t.mock.method(config, "openaiApiKey", () => "test");
  t.mock.method(config, "openaiSecurityKey", () => "test");

  const candidates = [item(1), item(2), item(3)];
  const clusters: RawEventCluster[] = [
    { representative: 2, members: [2, 3], score: 90, category: "world", rationale: "One major event." },
  ];
  const fetchMock = t.mock.method(
    globalThis,
    "fetch",
    async (_input: string | URL | Request, options?: RequestInit) => {
      const request = JSON.parse(String(options?.body)) as {
        messages: { role: string; content: string }[];
      };
      const prompt = request.messages.find((message) => message.role === "user")?.content ?? "";
      const limit = Math.min(config.miniAppTopN, candidates.length);
      assert.ok(prompt.includes(`Select up to ${limit} distinct events`));
      assert.ok(prompt.includes("Leave unselected material out of the response."));
      return Response.json({
        choices: [{ message: { content: JSON.stringify({ clusters }) } }],
      });
    },
  );

  const result = await selectEvents(candidates);
  assert.equal(fetchMock.mock.callCount(), 1);
  assert.deepEqual(result.events.map((event) => event.representativeIndex), [2]);
  assert.deepEqual(result.events[0]?.memberIndices, [2, 3]);
});

test("combines a launch and its video before localization and keeps their source links", async (t) => {
  t.mock.method(config, "useOpenAiProxy", () => true);
  t.mock.method(config, "openaiApiKey", () => "test");
  t.mock.method(config, "openaiSecurityKey", () => "test");
  const candidates = [
    { ...item(1), source: "BBC", title: "Moment Chinese space mission lifts off with first Pakistan astronaut aboard" },
    { ...item(2), source: "Euronews", title: "China sends first foreign astronaut to its space station as Pakistani joins Shenzhou 24 crew" },
    { ...item(3), source: "DW", title: "Pakistan's first astronaut returns from China's space station after Shenzhou-24 mission" },
    { ...item(4), link: "https://example.com/2?utm_source=rss#article", title: "First foreign visitor lands aboard orbital station" },
  ];
  const responses = [
    { clusters: [cluster(1), cluster(3), cluster(4), cluster(2, 95)] },
    {
      stories: [2, 3].map(id => ({
        id,
        title_ru: "Заголовок",
        title_en: "Headline",
        summary_ru: "Краткий текст.",
        summary_en: "Short summary.",
      })),
    },
  ];
  const fetchMock = t.mock.method(globalThis, "fetch", async () =>
    Response.json({
      choices: [{ message: { content: JSON.stringify(responses.shift()) } }],
    }),
  );
  const selected = await selectEvents(candidates);
  assert.equal(fetchMock.mock.callCount(), 1);
  assert.deepEqual(selected.events.map(event => event.representativeIndex), [2, 3]);
  assert.deepEqual(selected.events[0]?.memberIndices, [2, 1, 4]);

  const generated = await generateStories(selected.events);
  assert.equal(fetchMock.mock.callCount(), 2);
  assert.deepEqual(generated.stories.map(story => story.link), [candidates[1]!.link, candidates[2]!.link]);
  assert.deepEqual(generated.stories[0]?.additionalSources, [{ source: "BBC", link: candidates[0]!.link }]);
  assert.equal(generated.stories[1]?.additionalSources, undefined);
  const telegram = digestForLocale({ intro: { ru: "", en: "" }, stories: generated.stories }, "en", 10);
  assert.deepEqual(telegram.stories.map(story => story.link), generated.stories.map(story => story.link));
});

test("preserves different case outcomes, election rounds and mission IDs", () => {
  const titles = [
    "Canada’s Top Court Lets Quebec Use Controversial Measure for Secularism Law",
    "Canada’s top court largely upholds Quebec’s religious symbols ban",
    "Canada’s top court overturns Quebec’s religious symbols ban",
    "Canada’s top court upholds Quebec’s limits on agricultural exports",
    "Omondi wins Kenya's presidential election after a record turnout",
    "Omondi won Kenya's presidential election, electoral commission confirms",
    "Omondi wins Kenya's presidential election in the first round",
    "Omondi wins Kenya's presidential election in the runoff",
    "Chinese space mission lifts off with first Pakistan astronaut aboard",
    "China launches Shenzhou-24 with first Pakistan astronaut",
    "China launches Shenzhou-25 with first Pakistan astronaut",
  ];
  const candidates = titles.map((title, index) => ({ ...item(index + 1), title }));
  const clusters = repairClusters(candidates.map((_, index) => cluster(index + 1)), candidates.length);
  const merged = mergeDuplicateClusters(clusters, candidates);
  assert.deepEqual(merged.map(group => group.memberIndices), [
    [1, 2], [3], [4], [5, 6], [7], [8], [9, 10], [11],
  ]);
});

test("merges reports of the same exchange at Nvidia's Senate hearing", () => {
  const candidates = [
    {
      ...item(1),
      title: "Jensen Huang accused of having ‘sold out’ US during tense Senate hearing",
      summary: "Lawmakers accuse the Nvidia CEO of endangering US national security through an affair with a suspected spy.",
    },
    { ...item(2), title: "Jensen Huang admits sexual affair with Nvidia employee at Senate hearing" },
    { ...item(3), title: "Jensen Huang Grilled About Affair With Alice Huang in Senate Testimony" },
    { ...item(4), title: "Jensen Huang to be questioned about affair with Alice Huang at upcoming Senate hearing" },
    { ...item(5), title: "Jensen Huang questioned about Nvidia chip exports at Senate hearing" },
    { ...item(6), title: "Jensen Huang questioned about affair with Alice Huang at a second Senate hearing" },
  ];
  const clusters = repairClusters(candidates.map((_, index) => cluster(index + 1)), candidates.length);
  const merged = mergeDuplicateClusters(clusters, candidates);

  assert.deepEqual(merged.map(group => group.memberIndices), [[1], [2, 3], [4], [5], [6]]);
  assert.equal(merged[1]?.representativeIndex, 2);
  assert.equal(merged[1]?.score, clusters[1]?.score);
});

test("retries when cluster repair leaves no usable events and fails after two attempts", async (t) => {
  t.mock.method(config, "useOpenAiProxy", () => true);
  t.mock.method(config, "openaiApiKey", () => "test");
  t.mock.method(config, "openaiSecurityKey", () => "test");
  t.mock.method(console, "warn", () => {});

  const invalid: RawEventCluster = {
    representative: 3,
    members: [3],
    score: 90,
    category: "world",
    rationale: "Out-of-range candidate.",
  };
  const valid = { ...invalid, representative: 1, members: [1] };
  const responses = [invalid, valid, invalid, invalid];
  const fetchMock = t.mock.method(globalThis, "fetch", async () =>
    Response.json({
      choices: [{ message: { content: JSON.stringify({ clusters: [responses.shift()] }) } }],
    }),
  );
  const candidates = [item(1), item(2)];

  const selected = await selectEvents(candidates);
  assert.deepEqual(selected.calls.map((call) => call.ok), [false, true]);
  assert.deepEqual(selected.events.map((event) => event.representativeIndex), [1]);

  await assert.rejects(selectEvents(candidates), /no usable event clusters/);
  assert.equal(fetchMock.mock.callCount(), 4);
});

test("Telegram digest is the exact Mini App prefix", () => {
  const stories = Array.from({ length: 15 }, (_, index) => ({
    link: `https://example.com/${index}`,
    source: "Test",
    title: { ru: `Новость ${index}`, en: `Story ${index}` },
    summary: { ru: `Текст ${index}`, en: `Summary ${index}` },
    category: { ru: "Мир", en: "World" },
  }));
  const digest: BilingualDigest = {
    intro: { ru: "Вступление", en: "Intro" },
    stories,
  };

  const telegram = digestForLocale(digest, "en", 10);
  assert.deepEqual(
    telegram.stories.map((story) => story.link),
    stories.slice(0, 10).map((story) => story.link),
  );
});

test("Telegram digest uses channel intro without story count", () => {
  const stories = Array.from({ length: 30 }, (_, index) => ({
    link: `https://example.com/${index}`,
    source: "Test",
    title: { ru: `Новость ${index}`, en: `Story ${index}` },
    summary: { ru: `Текст ${index}`, en: `Summary ${index}` },
    category: { ru: "Мир", en: "World" },
  }));
  const digest: BilingualDigest = {
    intro: {
      ru: "Главные мировые события за последние несколько часов — 30 коротких новостей.",
      en: "The latest major world events in 30 concise stories.",
    },
    stories,
  };

  const telegram = digestForLocale(digest, "ru", 10);
  assert.equal(telegram.intro, "Главные мировые события за последние несколько часов.");
  assert.doesNotMatch(telegram.intro, /30/);
});

test("Telegram read-more prefers Telegraph URL when present", () => {
  const base = {
    title: "T",
    summary: "S",
    link: "https://source.example/a",
    source: "BBC",
    category: "World",
  };

  assert.equal(readMoreHref({ ...base, telegraphUrl: "https://telegra.ph/A" }), "https://telegra.ph/A");
  assert.equal(readMoreHref(base), "https://source.example/a");
});

test("AI cost includes responses later rejected by validation", () => {
  const calls: AiCallTelemetry[] = [
    {
      stage: "cluster",
      attempt: 1,
      ok: false,
      model: "gpt-4o-mini",
      latencyMs: 100,
      usage: { inputTokens: 1_000, outputTokens: 500, totalTokens: 1_500 },
      estimatedCostUsd: 0.00045,
      error: "Invalid schema",
    },
    {
      stage: "localize",
      attempt: 1,
      ok: true,
      model: "gpt-4o-mini",
      latencyMs: 100,
      usage: { inputTokens: 500, outputTokens: 500, totalTokens: 1_000 },
      estimatedCostUsd: 0.000375,
    },
  ];

  const cost = summarizeCost(calls);
  assert.equal(cost.complete, true);
  assert.equal(cost.inputTokens, 1_500);
  assert.equal(cost.outputTokens, 1_000);
  assert.equal(cost.estimatedTotalUsd, 0.000825);
});
