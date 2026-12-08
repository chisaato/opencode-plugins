import type { Model } from "@opencode/plugin";
import type { DiscoveredAgyModel } from "./acp/protocol.ts";
import { PROVIDER_ID } from "./constants.ts";

type ModelInfo = Model.Info;

// AGY ACP 实际上下文窗口上限为 512K，此处保留保守值 510K 留出协议开销
export const DEFAULT_AGY_CONTEXT_LIMIT = 510_000;

const DEFAULT_FALLBACK_MODELS: DiscoveredAgyModel[] = [
  {
    id: "gemini-2.5-pro",
    name: "Gemini 2.5 Pro",
    thinkingOptions: ["low", "medium", "high"],
  },
  {
    id: "gemini-2.5-flash",
    name: "Gemini 2.5 Flash",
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
        limit: {
          context: DEFAULT_AGY_CONTEXT_LIMIT,
          output: 65_536,
        },
      }) as unknown as ModelInfo,
  );
}
