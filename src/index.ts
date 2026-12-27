import { Plugin, Provider } from "@opencode/plugin"
import { AcpRuntime, type AcpPermissionDecision, type AcpPermissionRequest } from "./acp.js"
import {
  AGENT_ID_HEADER,
  AntigravityLanguageModel,
  FORK_SOURCE_HEADER,
  REQUEST_KIND_HEADER,
  SESSION_ID_HEADER,
} from "./language-model.js"
import { OpenCodeMcpBridge, type BridgeToolsMode } from "./mcp-bridge.js"
import { normalizeCatalog, parseStoredCatalog, toOpenCodeModels, type StoredCatalog } from "./models.js"

const PLUGIN_ID = "opencode-antigravity-acp"
const AISDK_PACKAGE = "@opencode/antigravity-acp"
const CATALOG_STORAGE_KEY = "catalog"
const SESSION_KEY_PREFIX = "session:"

interface ParsedPluginOptions {
  readonly command: string
  readonly args: ReadonlyArray<string>
  readonly mode?: string
  readonly autoApprove: boolean
  readonly bridgeTools: BridgeToolsMode
  readonly includeTools?: ReadonlyArray<string>
  readonly excludeTools?: ReadonlyArray<string>
  readonly providerId: string
  readonly providerName: string
}

interface PendingPermission {
  readonly resolve: (decision: AcpPermissionDecision) => void
  readonly options: AcpPermissionRequest["options"]
}

export default Plugin.define({
  id: PLUGIN_ID,
  async setup(ctx) {
    const opts = parsePluginOptions(ctx.options)
    const providerID = Provider.ID.make(opts.providerId)
    const cwd = ctx.location.directory

    const pendingPermissions = new Map<string, PendingPermission>()

    const handlePermissionRequest = async (request: AcpPermissionRequest): Promise<AcpPermissionDecision> => {
      if (!request.opencodeSessionId || request.options.length === 0) {
        return { outcome: "cancelled" }
      }

      const title = formatPermissionTitle(request)
      const description = formatPermissionDescription(request)
      const fieldOptions = request.options.map((opt) => ({
        value: opt.optionId,
        label: opt.name,
        ...(opt.kind ? { description: opt.kind } : {}),
      }))

      const form = await ctx.session.form.create({
        sessionID: request.opencodeSessionId as never,
        title,
        fields: [
          {
            key: "decision",
            type: "string",
            title: "Choose how Antigravity should proceed",
            description,
            required: true,
            default: fieldOptions[0]?.value,
            options: fieldOptions,
          },
        ],
      })

      return new Promise<AcpPermissionDecision>((resolve) => {
        pendingPermissions.set(form.id, { resolve, options: request.options })
      })
    }

    const runtime = new AcpRuntime({
      command: opts.command,
      args: opts.args,
      cwd,
      autoApprove: opts.autoApprove,
      loadStoredSessionId: async (opencodeSessionId) => {
        const stored = await ctx.storage.get(`${SESSION_KEY_PREFIX}${opencodeSessionId}`)
        return typeof stored === "string" && stored.length > 0 ? stored : undefined
      },
      saveStoredSessionId: async (opencodeSessionId, acpSessionId) => {
        await ctx.storage.set(`${SESSION_KEY_PREFIX}${opencodeSessionId}`, acpSessionId)
      },
      removeStoredSessionId: async (opencodeSessionId) => {
        await ctx.storage.remove(`${SESSION_KEY_PREFIX}${opencodeSessionId}`)
      },
      onPermissionRequest: handlePermissionRequest,
      onError: (message) => console.error(`[${PLUGIN_ID}] ${message}`),
    })

    const mcpBridge = new OpenCodeMcpBridge({
      listTools: () => ctx.tool.list(),
      mode: opts.bridgeTools,
      includeTools: opts.includeTools,
      excludeTools: opts.excludeTools,
    })

    let currentCatalog: StoredCatalog =
      parseStoredCatalog(await ctx.storage.get(CATALOG_STORAGE_KEY)) ?? { models: [] }

    await ctx.provider.transform((editor) => {
      editor.add({
        info: {
          ...Provider.Info.empty(providerID),
          name: opts.providerName,
          activation: "enabled",
          package: `aisdk:${AISDK_PACKAGE}`,
        },
        models: toOpenCodeModels(providerID, currentCatalog),
      })
    })

    await ctx.aisdk.hook("sdk", (event) => {
      if (event.package !== AISDK_PACKAGE) return
      event.sdk = {
        languageModel: (modelId: string) =>
          new AntigravityLanguageModel({
            providerId: opts.providerId,
            modelId,
            cwd,
            defaultMode: opts.mode,
            runtime,
            getMcpServers: (sessionId) => mcpBridge.getAcpMcpServers(sessionId),
          }),
      }
    })

    // Tag requests with kind, agent, session ID, and fork source for AntigravityLanguageModel.
    await ctx.session.hook(
      "model.request",
      async (event) => {
        event.headers[REQUEST_KIND_HEADER] = event.kind
        event.headers[SESSION_ID_HEADER] = event.sessionID
        event.headers[AGENT_ID_HEADER] = event.agent
        if (event.kind !== "primary") return
        try {
          const session = await ctx.session.get({ sessionID: event.sessionID })
          if (session.fork?.sessionID) {
            event.headers[FORK_SOURCE_HEADER] = session.fork.sessionID
          }
        } catch {
          // Session lookup is best-effort for fork propagation.
        }
      },
      { providerID: opts.providerId },
    )

    // Keep Antigravity in control of the agent loop and tool execution by clearing OpenCode's tool schemas.
    // Custom OpenCode tools are instead exposed to agy acp via the local MCP bridge.
    await ctx.session.hook(
      "context",
      (event) => {
        event.tools = {}
      },
      { providerID: opts.providerId },
    )

    // Antigravity handles its own transient retries internally.
    await ctx.session.hook(
      "retry",
      (event) => {
        event.decision = { retry: false }
      },
      { providerID: opts.providerId },
    )

    // Subscribe to session lifecycle and permission form responses.
    const eventAbort = new AbortController()
    const eventLoop = (async () => {
      const stream = ctx.event.subscribe({
        types: ["session.deleted", "form.replied", "form.cancelled"],
        signal: eventAbort.signal,
      })
      for await (const event of stream) {
        if (event.type === "session.deleted") {
          void runtime.closeSession(event.data.sessionID)
          continue
        }
        if (event.type === "form.replied") {
          const pending = pendingPermissions.get(event.data.id)
          if (!pending) continue
          pendingPermissions.delete(event.data.id)
          const selected = event.data.answer.decision
          if (typeof selected === "string" && pending.options.some((opt) => opt.optionId === selected)) {
            pending.resolve({ outcome: "selected", optionId: selected })
          } else {
            pending.resolve({ outcome: "cancelled" })
          }
          continue
        }
        if (event.type === "form.cancelled") {
          const pending = pendingPermissions.get(event.data.id)
          if (!pending) continue
          pendingPermissions.delete(event.data.id)
          pending.resolve({ outcome: "cancelled" })
        }
      }
    })().catch(() => undefined)

    // Discover live Antigravity models on startup (blocking if cache is empty, background refresh otherwise).
    const refreshCatalog = async () => {
      const discovered = normalizeCatalog(await runtime.discoverCatalog(cwd))
      if (discovered.models.length === 0) return
      if (JSON.stringify(discovered) === JSON.stringify(currentCatalog)) return
      currentCatalog = discovered
      await ctx.storage.set(CATALOG_STORAGE_KEY, discovered)
      await ctx.provider.reload()
    }

    if (currentCatalog.models.length === 0) {
      await refreshCatalog().catch((error) => {
        console.error(`[${PLUGIN_ID}] Initial catalog discovery failed: ${String(error)}`)
      })
    } else {
      void refreshCatalog().catch((error) => {
        console.error(`[${PLUGIN_ID}] Background catalog refresh failed: ${String(error)}`)
      })
    }

    return async () => {
      eventAbort.abort()
      for (const [, pending] of pendingPermissions) {
        pending.resolve({ outcome: "cancelled" })
      }
      pendingPermissions.clear()
      await Promise.allSettled([eventLoop, mcpBridge.stop(), runtime.dispose()])
    }
  },
})

function parsePluginOptions(raw: Record<string, unknown>): ParsedPluginOptions {
  const command = typeof raw.command === "string" && raw.command.length > 0 ? raw.command : "agy"
  const args = Array.isArray(raw.args) ? raw.args.filter((v): v is string => typeof v === "string") : []
  const mode = typeof raw.mode === "string" && raw.mode.length > 0 ? raw.mode : undefined
  const autoApprove = raw.autoApprove !== false
  const bridgeTools: BridgeToolsMode =
    raw.bridgeTools === "all" || raw.bridgeTools === "none" || raw.bridgeTools === "custom"
      ? raw.bridgeTools
      : "custom"
  const includeTools = Array.isArray(raw.includeTools)
    ? raw.includeTools.filter((v): v is string => typeof v === "string")
    : undefined
  const excludeTools = Array.isArray(raw.excludeTools)
    ? raw.excludeTools.filter((v): v is string => typeof v === "string")
    : undefined
  const providerId = typeof raw.providerId === "string" && raw.providerId.length > 0 ? raw.providerId : "antigravity"
  const providerName =
    typeof raw.providerName === "string" && raw.providerName.length > 0 ? raw.providerName : "Antigravity (ACP)"

  return {
    command,
    args,
    mode,
    autoApprove,
    bridgeTools,
    includeTools,
    excludeTools,
    providerId,
    providerName,
  }
}

function formatPermissionTitle(request: AcpPermissionRequest): string {
  const name = request.toolCall.title ?? request.toolCall.name ?? request.toolCall.kind ?? "Tool action"
  return `Antigravity permission: ${name}`
}

function formatPermissionDescription(request: AcpPermissionRequest): string {
  const parts: string[] = []
  if (request.toolCall.name) parts.push(`Tool: ${request.toolCall.name}`)
  if (request.toolCall.kind) parts.push(`Kind: ${request.toolCall.kind}`)
  if (request.toolCall.rawInput !== undefined) {
    try {
      parts.push(`Input: ${JSON.stringify(request.toolCall.rawInput, null, 2).slice(0, 800)}`)
    } catch {
      parts.push(`Input: ${String(request.toolCall.rawInput).slice(0, 800)}`)
    }
  }
  return parts.join("\n") || "Antigravity is requesting permission to run a tool."
}
