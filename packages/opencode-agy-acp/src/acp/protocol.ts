import type {
  InitializeResponse,
  SessionConfigOption,
  SessionConfigSelectOption,
} from "@agentclientprotocol/sdk";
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

export function normalizeThoughtLevel(
  thoughtLevel: string | undefined,
  configOptions?: readonly SessionConfigOption[] | null,
): string | undefined {
  if (!thoughtLevel || thoughtLevel === "default") return undefined;
  const thoughtOpt = findConfigOption(configOptions, "thought_level");
  if (thoughtOpt) {
    const validValues = flattenSelectOptions(thoughtOpt).map((o) => o.value);
    if (validValues.length === 0 || !validValues.includes(thoughtLevel)) {
      return undefined;
    }
  }
  return thoughtLevel;
}
