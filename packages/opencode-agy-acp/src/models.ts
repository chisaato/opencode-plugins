import type { Model } from "@opencode/plugin";
import type { DiscoveredAgyModel } from "./acp/protocol.ts";
import { PROVIDER_ID } from "./constants.ts";

type ModelInfo = Model.Info;

// AGY ACP Gemini 系列实际上下文窗口上限为 512K，保留保守值 510K 留出协议开销
export const DEFAULT_AGY_CONTEXT_LIMIT = 510_000;

const DEFAULT_FALLBACK_MODELS: DiscoveredAgyModel[] = [
  {
    id: "gemini-4-pro",
    name: "Gemini 4 Pro",
    thinkingOptions: ["low", "medium", "high", "xhigh"],
  },
  {
    id: "gemini-4-flash",
    name: "Gemini 4 Flash",
    thinkingOptions: ["low", "medium", "high", "xhigh"],
  },
  {
    id: "gemini-3.1-pro",
    name: "Gemini 3.1 Pro",
    thinkingOptions: ["low", "medium", "high", "xhigh"],
  },
  {
    id: "gemini-3-flash",
    name: "Gemini 3 Flash",
    thinkingOptions: ["low", "medium", "high"],
  },
  {
    id: "gemini-2.5-pro",
    name: "Gemini 2.5 Pro",
    thinkingOptions: ["low", "medium", "high", "xhigh"],
  },
  {
    id: "gemini-2.5-flash",
    name: "Gemini 2.5 Flash",
    thinkingOptions: ["low", "medium", "high"],
  },
  {
    id: "claude-opus-4-6-thinking",
    name: "Claude Opus 4.6 (Thinking)",
    thinkingOptions: ["low", "medium", "high", "xhigh"],
  },
  {
    id: "claude-sonnet-4-6",
    name: "Claude Sonnet 4.6",
    thinkingOptions: ["low", "medium", "high"],
  },
];

let cachedModels: DiscoveredAgyModel[] = [...DEFAULT_FALLBACK_MODELS];

export function getAgyModels(): DiscoveredAgyModel[] {
  return cachedModels;
}

export function setDiscoveredAgyModels(models: DiscoveredAgyModel[]): boolean {
  if (models.length === 0) return false;
  const prev = JSON.stringify(cachedModels);
  const next = JSON.stringify(models);
  if (prev === next) return false;
  cachedModels = models;
  return true;
}

// 按模型家族区分真实上下文与最大输出上限，避免 Claude / GPT-OSS 被错误标成 510K 导致延迟压缩或超限报错
export function resolveAgyModelLimits(modelId: string): { context: number; output: number } {
  const normalized = modelId.trim().toLowerCase();
  if (normalized.includes("claude")) {
    return { context: 200_000, output: 64_000 };
  }
  if (!normalized || normalized.includes("gemini")) {
    return { context: DEFAULT_AGY_CONTEXT_LIMIT, output: 65_536 };
  }
  return { context: 128_000, output: 32_768 };
}

export function buildAgyProviderModels(models: DiscoveredAgyModel[]): ModelInfo[] {
  return models.map(
    (model) =>
      ({
        id: model.id,
        modelID: model.id,
        providerID: PROVIDER_ID,
        name: model.name,
        capabilities: {
          tools: true,
          input: ["text", "image"],
          output: ["text"],
        },
        variants: model.thinkingOptions.map((level) => ({ id: level })),
        time: { released: 0 },
        cost: [],
        status: "active",
        enabled: true,
        limit: resolveAgyModelLimits(model.id),
      }) as unknown as ModelInfo,
  );
}
