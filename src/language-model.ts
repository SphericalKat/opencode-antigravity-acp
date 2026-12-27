import type {
  JSONValue,
  LanguageModelV3,
  LanguageModelV3CallOptions,
  LanguageModelV3Content,
  LanguageModelV3FinishReason,
  LanguageModelV3GenerateResult,
  LanguageModelV3Message,
  LanguageModelV3Prompt,
  LanguageModelV3StreamPart,
  LanguageModelV3StreamResult,
  LanguageModelV3Usage,
} from "@ai-sdk/provider"
import type { AcpContentBlock, AcpMcpServer, AcpRuntime, AcpSessionEvent, AcpToolCallUpdate, AcpUsage } from "./acp.js"

export const REQUEST_KIND_HEADER = "x-antigravity-request-kind"
export const SESSION_ID_HEADER = "x-opencode-session-id"
export const AGENT_ID_HEADER = "x-antigravity-agent"
export const FORK_SOURCE_HEADER = "x-antigravity-fork-source"

export interface AntigravityLanguageModelConfig {
  readonly providerId: string
  readonly modelId: string
  readonly cwd: string
  readonly defaultMode?: string
  readonly runtime: AcpRuntime
  readonly getMcpServers: (opencodeSessionId?: string) => Promise<AcpMcpServer[]>
}

export class AntigravityLanguageModel implements LanguageModelV3 {
  readonly specificationVersion = "v3" as const
  readonly provider: string
  readonly modelId: string
  readonly supportedUrls = {}

  constructor(private readonly config: AntigravityLanguageModelConfig) {
    this.provider = config.providerId
    this.modelId = config.modelId
  }

  async doGenerate(options: LanguageModelV3CallOptions): Promise<LanguageModelV3GenerateResult> {
    const { stream } = await this.doStream(options)
    const reader = stream.getReader()
    const content: LanguageModelV3Content[] = []
    let textBuffer = ""
    let reasoningBuffer = ""
    let finishReason: LanguageModelV3FinishReason = { unified: "stop", raw: "end_turn" }
    let usage: LanguageModelV3Usage = emptyUsage()

    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      if (value.type === "text-delta") {
        textBuffer += value.delta
      } else if (value.type === "reasoning-delta") {
        reasoningBuffer += value.delta
      } else if (value.type === "finish") {
        finishReason = value.finishReason
        usage = value.usage
      } else if (value.type === "error") {
        throw value.error
      }
    }

    if (reasoningBuffer) content.push({ type: "reasoning", text: reasoningBuffer })
    if (textBuffer) content.push({ type: "text", text: textBuffer })

    return { content, finishReason, usage, warnings: [] }
  }

  async doStream(options: LanguageModelV3CallOptions): Promise<LanguageModelV3StreamResult> {
    const headers = normalizeHeaders(options.headers)
    const requestKind = headers[REQUEST_KIND_HEADER]
    const sessionId = headers[SESSION_ID_HEADER]
    const agentId = headers[AGENT_ID_HEADER]
    const forkSourceId = headers[FORK_SOURCE_HEADER]

    const isPrimary = !requestKind || requestKind === "primary"
    const ephemeral = !isPrimary || !sessionId

    const providerOpts = options.providerOptions?.[this.provider]
    const thoughtLevel =
      typeof providerOpts?.thoughtLevel === "string"
        ? providerOpts.thoughtLevel
        : typeof providerOpts?.effort === "string"
          ? providerOpts.effort
          : undefined

    const mode = agentId === "plan" ? "plan" : this.config.defaultMode
    const hasExistingSession = !ephemeral && sessionId ? this.config.runtime.hasSession(sessionId) : false
    const promptBlocks = buildAcpPrompt(options.prompt, { ephemeral, hasExistingSession })

    const abortController = new AbortController()
    const signal = options.abortSignal
      ? AbortSignal.any([abortController.signal, options.abortSignal])
      : abortController.signal

    let cancelled = false
    let turnTask: Promise<void> | undefined

    const stream = new ReadableStream<LanguageModelV3StreamPart>({
      start: (controller) => {
        controller.enqueue({ type: "stream-start", warnings: [] })
        const translator = createStreamTranslator(this.modelId, (part) => {
          if (!cancelled) controller.enqueue(part)
        })

        turnTask = (async () => {
          const mcpServers = ephemeral ? [] : await this.config.getMcpServers(sessionId)
          const result = await this.config.runtime.runTurn({
            opencodeSessionId: ephemeral ? undefined : sessionId,
            forkFromOpencodeSessionId: ephemeral ? undefined : forkSourceId,
            cwd: this.config.cwd,
            modelId: this.modelId,
            thoughtLevel,
            mode,
            prompt: promptBlocks,
            mcpServers,
            ephemeral,
            signal,
            onEvent: (event) => translator.onEvent(event),
          })
          translator.finish(result.stopReason, result.usage)
          if (!cancelled) controller.close()
        })().catch((error) => {
          if (!cancelled) {
            controller.enqueue({ type: "error", error })
            controller.close()
          }
        })
      },
      cancel: async () => {
        cancelled = true
        abortController.abort()
        await turnTask?.catch(() => undefined)
      },
    })

    return { stream }
  }
}

function createStreamTranslator(modelId: string, emit: (part: LanguageModelV3StreamPart) => void) {
  let blockSeq = 0
  let openBlock: { kind: "text" | "reasoning"; id: string } | undefined
  let sentMetadata = false
  let latestUsage: AcpUsage | undefined

  const startedTools = new Map<string, string>()
  const finishedTools = new Set<string>()

  const ensureMetadata = (messageId?: string) => {
    if (sentMetadata) return
    sentMetadata = true
    emit({
      type: "response-metadata",
      id: messageId ?? `agy_${Date.now()}`,
      modelId,
      timestamp: new Date(),
    })
  }

  const closeOpenBlock = () => {
    if (!openBlock) return
    emit({ type: `${openBlock.kind}-end`, id: openBlock.id })
    openBlock = undefined
  }

  const emitToolCallIfNeeded = (call: AcpToolCallUpdate) => {
    if (startedTools.has(call.toolCallId)) return
    closeOpenBlock()
    ensureMetadata()
    const toolName = call.name ?? call.title ?? call.kind ?? "antigravity_tool"
    const input = serializeToolInput(call.rawInput ?? call.args, call.title)
    startedTools.set(call.toolCallId, toolName)
    emit({
      type: "tool-call",
      toolCallId: call.toolCallId,
      toolName,
      input,
      providerExecuted: true,
    })
  }

  const emitToolResultIfDone = (call: AcpToolCallUpdate) => {
    if (call.status !== "completed" && call.status !== "failed") return
    if (finishedTools.has(call.toolCallId)) return
    emitToolCallIfNeeded(call)
    finishedTools.add(call.toolCallId)
    const toolName = startedTools.get(call.toolCallId) ?? call.name ?? call.title ?? "antigravity_tool"
    emit({
      type: "tool-result",
      toolCallId: call.toolCallId,
      toolName,
      result: extractToolOutput(call),
      ...(call.status === "failed" ? { isError: true } : {}),
    })
  }

  return {
    onEvent(event: AcpSessionEvent) {
      if (event.kind === "usage") {
        if (event.turnUsage) latestUsage = event.turnUsage
        return
      }

      if (event.kind === "thought") {
        ensureMetadata(event.messageId)
        if (openBlock?.kind !== "reasoning") {
          closeOpenBlock()
          const id = `reasoning_${++blockSeq}`
          openBlock = { kind: "reasoning", id }
          emit({ type: "reasoning-start", id })
        }
        emit({ type: "reasoning-delta", id: openBlock.id, delta: event.text })
        return
      }

      if (event.kind === "text") {
        ensureMetadata(event.messageId)
        if (openBlock?.kind !== "text") {
          closeOpenBlock()
          const id = `text_${++blockSeq}`
          openBlock = { kind: "text", id }
          emit({ type: "text-start", id })
        }
        emit({ type: "text-delta", id: openBlock.id, delta: event.text })
        return
      }

      if (event.kind === "tool_call") {
        emitToolCallIfNeeded(event.call)
        emitToolResultIfDone(event.call)
        return
      }

      if (event.kind === "tool_call_update") {
        emitToolCallIfNeeded(event.call)
        emitToolResultIfDone(event.call)
      }
    },

    finish(stopReason: string, finalUsage?: AcpUsage) {
      closeOpenBlock()
      emit({
        type: "finish",
        finishReason: mapFinishReason(stopReason),
        usage: mapUsage(finalUsage ?? latestUsage),
      })
    },
  }
}

function buildAcpPrompt(
  prompt: LanguageModelV3Prompt,
  opts: { ephemeral: boolean; hasExistingSession: boolean },
): AcpContentBlock[] {
  if (opts.ephemeral) {
    const lines: string[] = []
    for (const msg of prompt) {
      const text = messageToPlainText(msg)
      if (!text) continue
      lines.push(`[${msg.role}]\n${text}`)
    }
    return [{ type: "text", text: lines.join("\n\n") || "Continue." }]
  }

  // Find the latest user message in OpenCode's history.
  let lastUserIdx = -1
  for (let i = prompt.length - 1; i >= 0; i--) {
    if (prompt[i]?.role === "user") {
      lastUserIdx = i
      break
    }
  }

  if (lastUserIdx === -1) {
    return [{ type: "text", text: "Continue." }]
  }

  const blocks: AcpContentBlock[] = []

  // If this is a fresh ACP session in a thread that already had turns on another model, carry prior context once.
  if (!opts.hasExistingSession && lastUserIdx > 0) {
    const historyLines: string[] = []
    for (let i = 0; i < lastUserIdx; i++) {
      const msg = prompt[i]
      if (!msg || msg.role === "system") continue
      const text = messageToPlainText(msg)
      if (!text) continue
      historyLines.push(`${msg.role.toUpperCase()}: ${text}`)
    }
    if (historyLines.length > 0) {
      blocks.push({
        type: "text",
        text: `<prior_conversation>\n${historyLines.join("\n\n")}\n</prior_conversation>`,
      })
    }
  }

  const latestUser = prompt[lastUserIdx]!
  if (latestUser.role === "user") {
    for (const part of latestUser.content) {
      if (part.type === "text") {
        if (part.text.length > 0) blocks.push({ type: "text", text: part.text })
      } else if (part.type === "file") {
        const converted = convertFilePart(part.data, part.mediaType, part.filename)
        if (converted) blocks.push(converted)
      }
    }
  }

  return blocks.length > 0 ? blocks : [{ type: "text", text: "Continue." }]
}

function convertFilePart(
  data: Uint8Array | string | URL,
  mediaType: string,
  filename?: string,
): AcpContentBlock | undefined {
  if (data instanceof URL) {
    return {
      type: "resource",
      resource: { uri: data.toString(), mimeType: mediaType },
    }
  }

  const base64 = typeof data === "string" ? data : Buffer.from(data).toString("base64")
  if (mediaType.startsWith("image/")) {
    return { type: "image", data: base64, mimeType: mediaType }
  }
  if (mediaType.startsWith("audio/")) {
    return { type: "audio", data: base64, mimeType: mediaType }
  }
  return {
    type: "resource",
    resource: {
      uri: `file:///${filename ?? "attachment"}`,
      mimeType: mediaType,
      blob: base64,
    },
  }
}

function messageToPlainText(msg: LanguageModelV3Message): string {
  if (msg.role === "system") return msg.content
  const chunks: string[] = []
  for (const part of msg.content) {
    if (part.type === "text") chunks.push(part.text)
    else if (part.type === "reasoning") chunks.push(part.text)
    else if (part.type === "tool-result") chunks.push(`[tool:${part.toolName}] ${JSON.stringify(part.output)}`)
  }
  return chunks.join("\n").trim()
}

function serializeToolInput(rawInput: unknown, title?: string): string {
  if (rawInput !== undefined && rawInput !== null) {
    if (typeof rawInput === "string") {
      try {
        JSON.parse(rawInput)
        return rawInput
      } catch {
        return JSON.stringify({ input: rawInput })
      }
    }
    try {
      return JSON.stringify(rawInput)
    } catch {
      return JSON.stringify({ title: title ?? "tool" })
    }
  }
  return JSON.stringify(title ? { title } : {})
}

function extractToolOutput(call: AcpToolCallUpdate): NonNullable<JSONValue> {
  if (Array.isArray(call.content) && call.content.length > 0) {
    const texts: string[] = []
    for (const item of call.content) {
      if (typeof item !== "object" || item === null) continue
      const obj = item as Record<string, unknown>
      if (obj.type === "content" && typeof obj.content === "object" && obj.content !== null) {
        const inner = obj.content as Record<string, unknown>
        if (inner.type === "text" && typeof inner.text === "string") {
          texts.push(inner.text)
          continue
        }
      }
      if (obj.type === "text" && typeof obj.text === "string") {
        texts.push(obj.text)
        continue
      }
      if (obj.type === "diff" && typeof obj.path === "string") {
        texts.push(`Edited ${obj.path}`)
        continue
      }
    }
    if (texts.length > 0) return texts.join("\n")
  }

  if (call.rawOutput !== undefined && call.rawOutput !== null) {
    if (typeof call.rawOutput === "string") return call.rawOutput
    if (typeof call.rawOutput === "object") {
      const rec = call.rawOutput as Record<string, unknown>
      if (typeof rec.output === "string") return rec.output
    }
    try {
      const cloned = JSON.parse(JSON.stringify(call.rawOutput)) as JSONValue
      if (cloned !== null) return cloned
    } catch {
      return String(call.rawOutput)
    }
  }

  return call.status === "failed" ? "Tool execution failed" : "Completed"
}

function mapFinishReason(stopReason: string): LanguageModelV3FinishReason {
  switch (stopReason) {
    case "end_turn":
      return { unified: "stop", raw: stopReason }
    case "max_tokens":
    case "max_turn_requests":
      return { unified: "length", raw: stopReason }
    case "refusal":
      return { unified: "content-filter", raw: stopReason }
    case "cancelled":
      return { unified: "other", raw: stopReason }
    default:
      return { unified: "stop", raw: stopReason }
  }
}

function mapUsage(usage?: AcpUsage): LanguageModelV3Usage {
  if (!usage) return emptyUsage()
  const totalIn = usage.inputTokens ?? 0
  const cacheRead = usage.cachedReadTokens ?? 0
  const cacheWrite = usage.cachedWriteTokens ?? 0
  const noCache = Math.max(0, totalIn - cacheRead)
  const totalOut = usage.outputTokens ?? 0
  const reasoning = usage.thoughtTokens ?? 0
  const textOut = Math.max(0, totalOut - reasoning)

  return {
    inputTokens: {
      total: totalIn,
      noCache,
      cacheRead,
      cacheWrite,
    },
    outputTokens: {
      total: totalOut,
      text: textOut,
      reasoning,
    },
  }
}

function emptyUsage(): LanguageModelV3Usage {
  return {
    inputTokens: { total: undefined, noCache: undefined, cacheRead: undefined, cacheWrite: undefined },
    outputTokens: { total: undefined, text: undefined, reasoning: undefined },
  }
}

function normalizeHeaders(headers?: Record<string, string | undefined>): Record<string, string> {
  const result: Record<string, string> = {}
  if (!headers) return result
  for (const [key, value] of Object.entries(headers)) {
    if (value !== undefined) result[key.toLowerCase()] = value
  }
  return result
}
