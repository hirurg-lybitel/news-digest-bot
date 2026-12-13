import OpenAI from "openai";
import type { ChatCompletionCreateParamsNonStreaming } from "openai/resources/chat/completions.js";
import type { CompletionUsage } from "openai/resources/completions.js";
import { config, LUNA_MODEL } from "./config.js";

const DEFAULT_PROXY_URL = "https://chatgpt-proxy.gdmn.app/openai";

type ProxyChatResponse = {
  model?: string;
  choices?: Array<{
    finish_reason?: string | null;
    message?: { content?: string | null };
  }>;
  usage?: Partial<CompletionUsage>;
  error?: { message?: string };
};

export type AiUsage = {
  inputTokens: number;
  cachedInputTokens?: number;
  cacheWriteTokens?: number;
  outputTokens: number;
  totalTokens: number;
};

export type ChatJsonResult = {
  content: string;
  model: string;
  finishReason: string | null;
  usage: AiUsage | null;
  latencyMs: number;
  estimatedCostUsd: number | null;
};

function normalizeUsage(usage: ProxyChatResponse["usage"] | null): AiUsage | null {
  if (!usage) return null;
  const inputTokens = usage.prompt_tokens ?? 0;
  const outputTokens = usage.completion_tokens ?? 0;
  return {
    inputTokens,
    cachedInputTokens: usage.prompt_tokens_details?.cached_tokens,
    cacheWriteTokens: usage.prompt_tokens_details?.cache_write_tokens,
    outputTokens,
    totalTokens: usage.total_tokens ?? inputTokens + outputTokens,
  };
}

function estimatedCostUsd(usage: AiUsage | null, model: string): number | null {
  if (!usage) return null;
  let weightedInput = usage.inputTokens;
  if (model === LUNA_MODEL) {
    // Chat Completions includes both cache reads and writes in prompt_tokens.
    const { cachedInputTokens = 0, cacheWriteTokens = 0 } = usage;
    const uncached = usage.inputTokens - cachedInputTokens - cacheWriteTokens;
    weightedInput = uncached + cachedInputTokens * 0.1 + cacheWriteTokens * 1.25;
  }
  return (
    (weightedInput * config.openaiInputUsdPerMillion +
      usage.outputTokens * config.openaiOutputUsdPerMillion) /
    1_000_000
  );
}

/** Same proxy flow as MCP-Nexus: gdmn.app forwards to OpenAI outside BY. */
async function chatViaProxy(
  params: ChatCompletionCreateParamsNonStreaming,
): Promise<ChatJsonResult> {
  const securityKey = config.openaiSecurityKey();
  const project = config.openaiProjectKey();
  const startedAt = Date.now();

  const response = await fetch(config.openaiProxyUrl() ?? DEFAULT_PROXY_URL, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      ...params,
      security_key: securityKey,
      openai_api_key: config.openaiApiKey(),
      ...(project ? { project } : {}),
    }),
  });

  const body = (await response.json()) as ProxyChatResponse;

  if (!response.ok) {
    const message =
      body.error?.message ?? `OpenAI proxy HTTP ${response.status}`;
    throw new Error(message);
  }

  const content = body.choices?.[0]?.message?.content;
  if (!content) {
    throw new Error("Empty OpenAI proxy response");
  }

  const usage = normalizeUsage(body.usage);
  return {
    content,
    model: body.model ?? params.model,
    finishReason: body.choices?.[0]?.finish_reason ?? null,
    usage,
    latencyMs: Date.now() - startedAt,
    estimatedCostUsd: estimatedCostUsd(usage, params.model),
  };
}

async function chatDirect(
  params: ChatCompletionCreateParamsNonStreaming,
): Promise<ChatJsonResult> {
  const client = new OpenAI({ apiKey: config.openaiApiKey() });
  const startedAt = Date.now();
  const completion = await client.chat.completions.create(params);
  const content = completion.choices[0]?.message?.content;
  if (!content) {
    throw new Error("Empty OpenAI response");
  }
  const usage = normalizeUsage(completion.usage);
  return {
    content,
    model: completion.model,
    finishReason: completion.choices[0]?.finish_reason ?? null,
    usage,
    latencyMs: Date.now() - startedAt,
    estimatedCostUsd: estimatedCostUsd(usage, params.model),
  };
}

export async function chatCompletionJson(
  params: ChatCompletionCreateParamsNonStreaming,
): Promise<ChatJsonResult> {
  if (params.model === LUNA_MODEL) {
    // Luna defaults to medium reasoning, which is incompatible with temperature.
    params = { ...params, reasoning_effort: "none" };
  }
  if (config.useOpenAiProxy()) {
    return chatViaProxy(params);
  }
  return chatDirect(params);
}
