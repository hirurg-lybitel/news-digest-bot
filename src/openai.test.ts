import assert from "node:assert/strict";
import test from "node:test";
import { config } from "./config.js";
import { chatCompletionJson } from "./openai.js";

for (const proxy of [true, false]) {
  test(`Luna keeps temperature and accounts for cache usage via ${proxy ? "proxy" : "SDK"}`, async (t) => {
    t.mock.method(config, "useOpenAiProxy", () => proxy);
    t.mock.method(config, "openaiApiKey", () => "test");
    t.mock.method(config, "openaiSecurityKey", () => "test");
    const fetchMock = t.mock.method(globalThis, "fetch", async (_url: unknown, options?: RequestInit) => {
      const request = JSON.parse(String(options?.body));
      assert.equal(request.model, "gpt-6-luna");
      assert.equal(request.reasoning_effort, "none");
      assert.equal(request.temperature, 0.25);
      return Response.json({
        model: request.model,
        choices: [{ message: { content: "{}" }, finish_reason: "stop" }],
        usage: {
          prompt_tokens: 4_000,
          prompt_tokens_details: { cached_tokens: 2_000, cache_write_tokens: 1_000 },
          completion_tokens: 500,
          total_tokens: 4_500,
        },
      });
    });

    const result = await chatCompletionJson({
      model: "gpt-6-luna",
      messages: [{ role: "user", content: "Return JSON." }],
      temperature: 0.25,
    });
    assert.equal(fetchMock.mock.callCount(), 1);
    assert.equal(result.usage?.inputTokens, 4_000);
    assert.equal(result.usage?.cachedInputTokens, 2_000);
    assert.equal(result.usage?.cacheWriteTokens, 1_000);
    // 1,000 regular input tokens + 200 for reads + 1,250 for writes.
    assert.equal(
      result.estimatedCostUsd,
      (2_450 * config.openaiInputUsdPerMillion + 500 * config.openaiOutputUsdPerMillion) / 1e6,
    );
  });
}

test("a model override receives no Luna-specific parameters or cache pricing", async (t) => {
  t.mock.method(config, "useOpenAiProxy", () => true);
  t.mock.method(config, "openaiApiKey", () => "test");
  t.mock.method(config, "openaiSecurityKey", () => "test");
  t.mock.method(globalThis, "fetch", async (_url: unknown, options?: RequestInit) => {
    const request = JSON.parse(String(options?.body));
    assert.equal(request.model, "other-model");
    assert.ok(!("reasoning_effort" in request));
    return Response.json({
      choices: [{ message: { content: "{}" } }],
      usage: { prompt_tokens: 2_000, prompt_tokens_details: { cached_tokens: 1_000 } },
    });
  });
  const result = await chatCompletionJson({
    model: "other-model",
    messages: [{ role: "user", content: "Return JSON." }],
  });
  assert.equal(result.estimatedCostUsd, 2_000 * config.openaiInputUsdPerMillion / 1e6);
});
