import type {
  InitializeResponse,
  SessionConfigOption,
  SessionConfigSelectOption,
} from "@agentclientprotocol/sdk/unstable";
import {
  STANDALONE_EXECUTOR_ERROR_RE,
  TRAILING_EXECUTOR_ERROR_RE,
} from "../constants.ts";

export interface DiscoveredAgyModel {
  id: string;
  name: string;
  description?: string;
  thinkingOptions: string[];
}

export interface AgyTurnUsage {
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  cachedReadTokens?: number;
  cachedWriteTokens?: number;
  thoughtTokens?: number;
  // 来自 ACP usage_update.used 的真实当前上下文窗口占用，用于避免多步工具调用累加导致的上下文百分比虚高
  contextUsedTokens?: number;
  // 本轮内部执行的工具批次计数，用于在无 usage_update 的直连模式下反推单轮热前缀占用
  toolBatches?: number;
}

export interface AgyToolCallEvent {
  id: string;
  name?: string;
  kind?: string;
  title?: string;
  status?: string;
  rawInput?: unknown;
  rawOutput?: unknown;
  content?: unknown;
  locations?: unknown;
  meta?: unknown;
  isUpdate: boolean;
}

export interface AgyPromptCallbacks {
  onTextChunk?: (text: string) => void;
  onThoughtChunk?: (text: string) => void;
  onToolCall?: (id: string, title: string, status?: string) => void;
  onToolCallEvent?: (event: AgyToolCallEvent) => void;
}

export function extractExecutorError(text: string): string | undefined {
  if (!text) return undefined;
  const match =
    TRAILING_EXECUTOR_ERROR_RE.exec(text) ?? STANDALONE_EXECUTOR_ERROR_RE.exec(text);
  return match?.[1];
}

export function flattenSelectOptions(
  option: SessionConfigOption | undefined,
): SessionConfigSelectOption[] {
  if (!option || option.type !== "select") return [];
  const result: SessionConfigSelectOption[] = [];
  for (const item of option.options) {
    if ("options" in item) {
      result.push(...item.options);
    } else {
      result.push(item);
    }
  }
  return result;
}

export function findConfigOption(
  options: readonly SessionConfigOption[] | null | undefined,
  category: string,
): SessionConfigOption | undefined {
  if (!options) return undefined;
  return options.find((opt) => opt.category === category || opt.id === category);
}

export function readSelectCurrentValue(
  options: readonly SessionConfigOption[] | null | undefined,
  category: string,
): string | null {
  const opt = findConfigOption(options, category);
  return opt?.type === "select" ? opt.currentValue : null;
}

export function supportsAppendSystemPrompt(init: InitializeResponse | undefined): boolean {
  const meta = init?.agentCapabilities?._meta as
    | { antigravity?: { systemPrompt?: { append?: unknown } } }
    | undefined;
  return meta?.antigravity?.systemPrompt?.append === true;
}

export function extractAccountTier(meta: unknown): string | undefined {
  if (!meta || typeof meta !== "object") return undefined;
  const agy = (meta as { antigravity?: unknown }).antigravity;
  if (!agy || typeof agy !== "object") return undefined;
  const tier = (agy as { tier?: unknown }).tier;
  if (!tier || typeof tier !== "object") return undefined;
  const name = (tier as { name?: unknown }).name;
  return typeof name === "string" && name.trim() ? name.trim() : undefined;
}

const THOUGHT_LEVEL_LADDER = ["low", "medium", "high", "xhigh"] as const;

const THOUGHT_LEVEL_ALIASES: Record<string, string> = {
  minimal: "low",
  min: "low",
  max: "xhigh",
  maximum: "xhigh",
  "extra-high": "xhigh",
  extra_high: "xhigh",
};

// 将外部推理档位别名归一化，并在模型可选档位受限时按有序阶梯就近夹逼，避免因超界直接退化为默认档
export function normalizeThoughtLevel(
  thoughtLevel: string | undefined,
  configOptions?: readonly SessionConfigOption[] | null,
): string | undefined {
  const raw = thoughtLevel?.trim();
  if (!raw) return undefined;
  const lower = raw.toLowerCase();
  if (lower === "default") return undefined;

  const canonical = THOUGHT_LEVEL_ALIASES[lower] ?? lower;
  const thoughtOpt = findConfigOption(configOptions, "thought_level");
  if (!thoughtOpt) {
    return canonical;
  }

  const validValues = flattenSelectOptions(thoughtOpt).map((o) => o.value);
  if (validValues.length === 0) {
    return undefined;
  }
  if (validValues.includes(raw)) {
    return raw;
  }
  if (validValues.includes(lower)) {
    return lower;
  }
  if (validValues.includes(canonical)) {
    return canonical;
  }

  const targetIdx = THOUGHT_LEVEL_LADDER.indexOf(
    canonical as (typeof THOUGHT_LEVEL_LADDER)[number],
  );
  if (targetIdx === -1) {
    return undefined;
  }

  let bestValue: string | undefined;
  let bestIdx = -1;
  let bestDist = Number.POSITIVE_INFINITY;
  for (const candidate of validValues) {
    const candIdx = THOUGHT_LEVEL_LADDER.indexOf(
      candidate as (typeof THOUGHT_LEVEL_LADDER)[number],
    );
    if (candIdx === -1) continue;
    const dist = Math.abs(candIdx - targetIdx);
    if (dist < bestDist || (dist === bestDist && candIdx > bestIdx)) {
      bestDist = dist;
      bestIdx = candIdx;
      bestValue = candidate;
    }
  }

  return bestValue;
}
