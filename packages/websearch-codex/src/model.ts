import type { Model } from "@opencode/plugin/effect"

export const modelID = (model: Model.Info): string => model.modelID ?? model.id

// ChatGPT-plan tokens only authorize Codex-eligible models, so the first
// OpenAI model OpenCode lists is already a usable one. Prefer Luna (the cheap
// series), then the newest GPT generation. A model whose name contains codex
// is a rare fallback now that the 6 series is mainstream.
export function pickModel(models: readonly Model.Info[], preferred?: string): string | undefined {
  if (preferred) return preferred.replace(/^openai\//, "")
  const openai = models.filter((model) => model.providerID === "openai")
  const luna = openai.find((model) => /luna/i.test(modelID(model)))
  const codex = openai.find((model) => /codex/i.test(modelID(model)))
  const gpt =
    openai.find((model) => /^gpt-6/i.test(modelID(model))) ??
    openai.find((model) => /^gpt-5/i.test(modelID(model)))
  const chosen = luna ?? codex ?? gpt ?? openai[0]
  return chosen ? modelID(chosen) : undefined
}
