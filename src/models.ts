import { Model, type Provider } from "@opencode/plugin"
import type { AcpCatalog } from "./acp.js"

export type StoredModelEntry = {
  readonly id: string
  readonly name: string
  readonly thoughtLevels: string[]
  readonly defaultThoughtLevel?: string
  readonly contextWindow: number
}

export type StoredCatalog = {
  readonly models: StoredModelEntry[]
}

const DEFAULT_CONTEXT_WINDOW = 1_048_576
const THOUGHT_LEVEL_ORDER = ["none", "low", "medium", "high", "xhigh", "max"] as const

export function normalizeCatalog(acp: AcpCatalog): StoredCatalog {
  const contextWindow = acp.contextWindow && acp.contextWindow > 0 ? acp.contextWindow : DEFAULT_CONTEXT_WINDOW
  const modelConfig = acp.configOptions.find((opt) => opt.id === "model" || opt.category === "model")
  const thoughtConfig = acp.configOptions.find((opt) => opt.id === "thought_level" || opt.category === "thought_level")
  const defaultThought = thoughtConfig?.currentValue

  // Prefer base models from configOptions("model") and discover exact supported thought levels from availableModels.
  if (modelConfig?.options && modelConfig.options.length > 0) {
    const models: StoredModelEntry[] = modelConfig.options.map((base) => {
      const levels = findThoughtLevelsForBase(base.value, acp.availableModels)
      const defaultLevel = defaultThought && levels.includes(defaultThought) ? defaultThought : levels[0]
      return {
        id: base.value,
        name: base.name,
        thoughtLevels: levels,
        defaultThoughtLevel: defaultLevel,
        contextWindow,
      }
    })
    return { models }
  }

  // Fallback: expose availableModels directly when configOptions("model") is absent.
  return {
    models: acp.availableModels.map((entry) => ({
      id: entry.modelId,
      name: entry.name,
      thoughtLevels: [],
      contextWindow,
    })),
  }
}

export function toOpenCodeModels(providerID: Provider.ID, catalog: StoredCatalog): Model.Info[] {
  return catalog.models.map((entry) => {
    const base = Model.Info.default(providerID, Model.ID.make(entry.id))
    const variants = entry.thoughtLevels.map((level) => ({
      id: Model.VariantID.make(level),
      settings: { thoughtLevel: level },
    }))
    const defaultVariant =
      entry.defaultThoughtLevel && entry.thoughtLevels.includes(entry.defaultThoughtLevel)
        ? Model.VariantID.make(entry.defaultThoughtLevel)
        : undefined

    return {
      ...base,
      name: entry.name,
      capabilities: {
        tools: true,
        input: ["text", "image", "audio", "pdf"],
        output: ["text"],
      },
      limit: {
        context: entry.contextWindow,
        output: 0,
      },
      variants,
      ...(defaultVariant ? { experimental: { defaultVariant } } : {}),
      cost: [],
      status: "active",
      enabled: true,
    }
  })
}

export function parseStoredCatalog(value: unknown): StoredCatalog | undefined {
  if (typeof value !== "object" || value === null) return undefined
  const rawModels = (value as { models?: unknown }).models
  if (!Array.isArray(rawModels)) return undefined
  const models: StoredModelEntry[] = []
  for (const item of rawModels) {
    if (typeof item !== "object" || item === null) continue
    const rec = item as Record<string, unknown>
    if (typeof rec.id !== "string" || typeof rec.name !== "string") continue
    const thoughtLevels = Array.isArray(rec.thoughtLevels)
      ? rec.thoughtLevels.filter((v): v is string => typeof v === "string")
      : []
    const defaultThoughtLevel = typeof rec.defaultThoughtLevel === "string" ? rec.defaultThoughtLevel : undefined
    const contextWindow = typeof rec.contextWindow === "number" && rec.contextWindow > 0
      ? rec.contextWindow
      : DEFAULT_CONTEXT_WINDOW
    models.push({ id: rec.id, name: rec.name, thoughtLevels, defaultThoughtLevel, contextWindow })
  }
  return models.length > 0 ? { models } : undefined
}

function findThoughtLevelsForBase(
  baseId: string,
  availableModels: ReadonlyArray<{ readonly modelId: string }>,
): string[] {
  const prefix = `${baseId}-`
  const found = new Set<string>()
  for (const candidate of availableModels) {
    if (!candidate.modelId.startsWith(prefix)) continue
    const suffix = candidate.modelId.slice(prefix.length)
    if (THOUGHT_LEVEL_ORDER.includes(suffix as (typeof THOUGHT_LEVEL_ORDER)[number])) {
      found.add(suffix)
    }
  }
  return THOUGHT_LEVEL_ORDER.filter((level) => found.has(level))
}
