import type { AgyTurnUsage } from "./acp/protocol.ts";

export interface NormalizedAgyUsage {
  promptTokens: number;
  nonCachedInputTokens: number;
  cachedReadTokens: number;
  cachedWriteTokens: number;
  outputTokens: number;
  visibleOutputTokens: number;
  reasoningTokens: number;
}

/**
 * 统一折算 ACP usage 与实时上下文占用：
 * 1) 判断 inputTokens 是“纯非缓存输入”还是“已含缓存总输入”
 * 2) 当多步工具调用累加的输入超过 usage_update.used 时，按当前上下文窗口等比收敛
 */
export function normalizeAgyUsage(usage: AgyTurnUsage | undefined): NormalizedAgyUsage | undefined {
  if (!usage) return undefined;

  const rawInput = Math.max(0, usage.inputTokens ?? 0);
  const cachedRead = Math.max(0, usage.cachedReadTokens ?? 0);
  const cachedWrite = Math.max(0, usage.cachedWriteTokens ?? 0);
  const cacheTotal = cachedRead + cachedWrite;
  const outputTokens = Math.max(0, usage.outputTokens ?? 0);
  const reasoningTokens = Math.max(0, usage.thoughtTokens ?? 0);
  const visibleOutputTokens = Math.max(0, outputTokens - reasoningTokens);
  const totalTokens = Math.max(0, usage.totalTokens ?? 0);

  let rawNonCached = rawInput;
  let rawPromptTokens = rawInput;

  if (cacheTotal > 0) {
    let inputExcludesCache: boolean;
    if (rawInput < cacheTotal) {
      inputExcludesCache = true;
    } else if (totalTokens > 0) {
      const diffExcludingCache = Math.abs(rawInput + cacheTotal + outputTokens - totalTokens);
      const diffIncludingCache = Math.abs(rawInput + outputTokens - totalTokens);
      inputExcludesCache = diffExcludingCache <= diffIncludingCache;
    } else {
      inputExcludesCache = false;
    }

    if (inputExcludesCache) {
      rawNonCached = rawInput;
      rawPromptTokens = rawInput + cacheTotal;
    } else {
      rawPromptTokens = rawInput;
      rawNonCached = Math.max(0, rawInput - cacheTotal);
    }
  }

  let promptTokens = rawPromptTokens;
  let scaledCachedRead = cachedRead;
  let scaledCachedWrite = cachedWrite;
  let scaledNonCached = rawNonCached;

  if (
    typeof usage.contextUsedTokens === "number" &&
    Number.isFinite(usage.contextUsedTokens) &&
    usage.contextUsedTokens > 0 &&
    rawPromptTokens > usage.contextUsedTokens
  ) {
    promptTokens = Math.round(usage.contextUsedTokens);
    const scale = rawPromptTokens > 0 ? promptTokens / rawPromptTokens : 1;
    scaledCachedRead = Math.min(promptTokens, Math.round(cachedRead * scale));
    scaledCachedWrite = Math.min(
      Math.max(0, promptTokens - scaledCachedRead),
      Math.round(cachedWrite * scale),
    );
    scaledNonCached = Math.max(0, promptTokens - scaledCachedRead - scaledCachedWrite);
  }

  return {
    promptTokens,
    nonCachedInputTokens: scaledNonCached,
    cachedReadTokens: scaledCachedRead,
    cachedWriteTokens: scaledCachedWrite,
    outputTokens,
    visibleOutputTokens,
    reasoningTokens,
  };
}
