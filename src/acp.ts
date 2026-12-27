import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process"
import { createInterface, type Interface as ReadlineInterface } from "node:readline"

export interface AcpMcpServerHttp {
  readonly type: "http"
  readonly name: string
  readonly url: string
  readonly headers: ReadonlyArray<{ readonly name: string; readonly value: string }>
}

export interface AcpMcpServerStdio {
  readonly name: string
  readonly command: string
  readonly args: ReadonlyArray<string>
  readonly env: ReadonlyArray<{ readonly name: string; readonly value: string }>
}

export type AcpMcpServer = AcpMcpServerHttp | AcpMcpServerStdio

export type AcpContentBlock =
  | { readonly type: "text"; readonly text: string }
  | { readonly type: "image"; readonly data: string; readonly mimeType: string }
  | { readonly type: "audio"; readonly data: string; readonly mimeType: string }
  | {
      readonly type: "resource"
      readonly resource: {
        readonly uri: string
        readonly mimeType?: string
        readonly text?: string
        readonly blob?: string
      }
    }

export interface AcpAvailableModel {
  readonly modelId: string
  readonly name: string
}

export interface AcpConfigOptionValue {
  readonly value: string
  readonly name: string
  readonly description?: string
}

export interface AcpConfigOption {
  readonly id: string
  readonly name: string
  readonly category?: string
  readonly type?: string
  readonly currentValue?: string
  readonly options?: ReadonlyArray<AcpConfigOptionValue>
}

export interface AcpCatalog {
  readonly availableModels: ReadonlyArray<AcpAvailableModel>
  readonly configOptions: ReadonlyArray<AcpConfigOption>
  readonly currentModelId?: string
  readonly contextWindow?: number
}

export interface AcpUsage {
  readonly inputTokens?: number
  readonly outputTokens?: number
  readonly cachedReadTokens?: number
  readonly cachedWriteTokens?: number
  readonly thoughtTokens?: number
  readonly totalTokens?: number
}

export interface AcpToolCallUpdate {
  readonly toolCallId: string
  readonly name?: string
  readonly title?: string
  readonly kind?: string
  readonly status?: string
  readonly rawInput?: unknown
  readonly args?: unknown
  readonly rawOutput?: unknown
  readonly content?: ReadonlyArray<unknown>
}

export type AcpSessionEvent =
  | { readonly kind: "text"; readonly text: string; readonly messageId?: string }
  | { readonly kind: "thought"; readonly text: string; readonly messageId?: string }
  | { readonly kind: "tool_call"; readonly call: AcpToolCallUpdate }
  | { readonly kind: "tool_call_update"; readonly call: AcpToolCallUpdate }
  | { readonly kind: "usage"; readonly used?: number; readonly size?: number; readonly turnUsage?: AcpUsage }
  | { readonly kind: "title"; readonly title: string }

export interface AcpPermissionOption {
  readonly optionId: string
  readonly name: string
  readonly kind?: string
}

export interface AcpPermissionRequest {
  readonly acpSessionId: string
  readonly opencodeSessionId?: string
  readonly toolCall: {
    readonly toolCallId?: string
    readonly title?: string
    readonly name?: string
    readonly kind?: string
    readonly rawInput?: unknown
  }
  readonly options: ReadonlyArray<AcpPermissionOption>
}

export type AcpPermissionDecision =
  | { readonly outcome: "selected"; readonly optionId: string }
  | { readonly outcome: "cancelled" }

export interface AcpTurnRequest {
  readonly opencodeSessionId?: string
  readonly forkFromOpencodeSessionId?: string
  readonly cwd: string
  readonly modelId: string
  readonly thoughtLevel?: string
  readonly mode?: string
  readonly prompt: ReadonlyArray<AcpContentBlock>
  readonly mcpServers?: ReadonlyArray<AcpMcpServer>
  readonly ephemeral?: boolean
  readonly signal?: AbortSignal
  readonly onEvent: (event: AcpSessionEvent) => void
}

export interface AcpTurnResult {
  readonly acpSessionId: string
  readonly stopReason: string
  readonly usage?: AcpUsage
}

export interface AcpRuntimeOptions {
  readonly command: string
  readonly args?: ReadonlyArray<string>
  readonly cwd: string
  readonly autoApprove?: boolean
  readonly loadStoredSessionId?: (opencodeSessionId: string) => Promise<string | undefined>
  readonly saveStoredSessionId?: (opencodeSessionId: string, acpSessionId: string) => Promise<void>
  readonly removeStoredSessionId?: (opencodeSessionId: string) => Promise<void>
  readonly onPermissionRequest?: (request: AcpPermissionRequest) => Promise<AcpPermissionDecision>
  readonly onError?: (message: string) => void
}

interface PendingRpc {
  readonly resolve: (value: unknown) => void
  readonly reject: (error: Error) => void
}

interface ActiveSession {
  readonly acpSessionId: string
  modelId?: string
  thoughtLevel?: string
  mode?: string
  mcpConfigured: boolean
}

export class AcpRuntime {
  private proc: ChildProcessWithoutNullStreams | undefined
  private rl: ReadlineInterface | undefined
  private starting: Promise<void> | undefined
  private nextId = 1
  private disposed = false

  private readonly pending = new Map<number, PendingRpc>()
  private readonly sessions = new Map<string, ActiveSession>()
  private readonly acpToOpenCode = new Map<string, string>()
  private readonly turnListeners = new Map<string, (event: AcpSessionEvent) => void>()
  private readonly sessionQueues = new Map<string, Promise<void>>()
  private readonly stderrTail: string[] = []
  private lastContextWindow: number | undefined

  constructor(private readonly options: AcpRuntimeOptions) {}

  async discoverCatalog(cwd = this.options.cwd): Promise<AcpCatalog> {
    await this.ensureReady()
    let contextWindow: number | undefined
    const response = asRecord(
      await this.request("session/new", {
        cwd,
        mcpServers: [],
      }),
    )
    const sessionId = readString(response?.sessionId)
    if (!sessionId) {
      throw new Error("Antigravity ACP session/new did not return a sessionId")
    }
    const availableModels = parseAvailableModels(asRecord(response?.models)?.availableModels)
    const configOptions = parseConfigOptions(response?.configOptions)
    const currentModelId = readString(asRecord(response?.models)?.currentModelId)
    contextWindow = this.lastContextWindow
    await this.closeAcpSessionQuietly(sessionId)
    return { availableModels, configOptions, currentModelId, contextWindow }
  }

  async runTurn(request: AcpTurnRequest): Promise<AcpTurnResult> {
    if (request.ephemeral || !request.opencodeSessionId) {
      return this.executeTurn(request)
    }
    // Serialize concurrent turns on the same OpenCode session so ACP session state never interleaves.
    const previous = this.sessionQueues.get(request.opencodeSessionId) ?? Promise.resolve()
    let release!: () => void
    const current = new Promise<void>((resolve) => {
      release = resolve
    })
    const chained = previous.then(() => current)
    this.sessionQueues.set(request.opencodeSessionId, chained)
    await previous
    try {
      return await this.executeTurn(request)
    } finally {
      release()
      if (this.sessionQueues.get(request.opencodeSessionId) === chained) {
        this.sessionQueues.delete(request.opencodeSessionId)
      }
    }
  }

  hasSession(opencodeSessionId: string): boolean {
    return this.sessions.has(opencodeSessionId)
  }

  async closeSession(opencodeSessionId: string): Promise<void> {
    const existing = this.sessions.get(opencodeSessionId)
    this.sessions.delete(opencodeSessionId)
    if (existing) {
      this.acpToOpenCode.delete(existing.acpSessionId)
      await this.closeAcpSessionQuietly(existing.acpSessionId)
    }
    await this.options.removeStoredSessionId?.(opencodeSessionId).catch(() => undefined)
  }

  async dispose(): Promise<void> {
    this.disposed = true
    const proc = this.proc
    this.cleanupProcess(new Error("Antigravity ACP runtime disposed"))
    if (proc && proc.exitCode === null && !proc.killed) {
      proc.kill("SIGTERM")
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          if (proc.exitCode === null) proc.kill("SIGKILL")
          resolve()
        }, 1500)
        proc.once("exit", () => {
          clearTimeout(timer)
          resolve()
        })
      })
    }
  }

  private async executeTurn(request: AcpTurnRequest): Promise<AcpTurnResult> {
    await this.ensureReady()
    const session = request.ephemeral || !request.opencodeSessionId
      ? await this.createEphemeralSession(request.cwd)
      : await this.ensurePersistentSession(request)

    const { acpSessionId } = session
    await this.applySessionSettings(session, request.modelId, request.thoughtLevel, request.mode)

    this.turnListeners.set(acpSessionId, request.onEvent)
    const onAbort = () => {
      void this.notify("session/cancel", { sessionId: acpSessionId })
    }
    request.signal?.addEventListener("abort", onAbort, { once: true })

    try {
      const result = asRecord(
        await this.request("session/prompt", {
          sessionId: acpSessionId,
          prompt: request.prompt,
        }),
      )
      const stopReason = readString(result?.stopReason) ?? "end_turn"
      const usage = parseUsage(result?.usage)
      return { acpSessionId, stopReason, usage }
    } finally {
      request.signal?.removeEventListener("abort", onAbort)
      this.turnListeners.delete(acpSessionId)
      if (request.ephemeral || !request.opencodeSessionId) {
        await this.closeAcpSessionQuietly(acpSessionId)
      }
    }
  }

  private async createEphemeralSession(cwd: string): Promise<ActiveSession> {
    const response = asRecord(
      await this.request("session/new", {
        cwd,
        mcpServers: [],
      }),
    )
    const acpSessionId = readString(response?.sessionId)
    if (!acpSessionId) {
      throw new Error("Antigravity ACP did not return a sessionId for ephemeral turn")
    }
    return { acpSessionId, mcpConfigured: false }
  }

  private async ensurePersistentSession(request: AcpTurnRequest): Promise<ActiveSession> {
    const opencodeSessionId = request.opencodeSessionId!
    const cached = this.sessions.get(opencodeSessionId)
    if (cached) return cached

    const mcpServers = request.mcpServers ?? []

    // Try resuming a previously stored ACP session ID (survives OpenCode restarts).
    const storedId = await this.options.loadStoredSessionId?.(opencodeSessionId).catch(() => undefined)
    if (storedId) {
      const resumed = await this.tryResumeSession(storedId, request.cwd, mcpServers)
      if (resumed) {
        this.registerSession(opencodeSessionId, resumed)
        return resumed
      }
    }

    // Try forking from a parent ACP session if OpenCode forked this conversation.
    if (request.forkFromOpencodeSessionId) {
      const parentId =
        this.sessions.get(request.forkFromOpencodeSessionId)?.acpSessionId ??
        (await this.options.loadStoredSessionId?.(request.forkFromOpencodeSessionId).catch(() => undefined))
      if (parentId) {
        const forked = await this.tryForkSession(parentId, request.cwd, mcpServers)
        if (forked) {
          this.registerSession(opencodeSessionId, forked)
          await this.options.saveStoredSessionId?.(opencodeSessionId, forked.acpSessionId).catch(() => undefined)
          return forked
        }
      }
    }

    const response = asRecord(
      await this.request("session/new", {
        cwd: request.cwd,
        mcpServers,
      }),
    )
    const acpSessionId = readString(response?.sessionId)
    if (!acpSessionId) {
      throw new Error("Antigravity ACP session/new did not return a sessionId")
    }
    const created: ActiveSession = {
      acpSessionId,
      modelId: readString(asRecord(response?.models)?.currentModelId),
      mcpConfigured: mcpServers.length > 0,
    }
    this.registerSession(opencodeSessionId, created)
    await this.options.saveStoredSessionId?.(opencodeSessionId, acpSessionId).catch(() => undefined)
    return created
  }

  private async tryResumeSession(
    acpSessionId: string,
    cwd: string,
    mcpServers: ReadonlyArray<AcpMcpServer>,
  ): Promise<ActiveSession | undefined> {
    try {
      await this.request("session/resume", {
        sessionId: acpSessionId,
        cwd,
        mcpServers,
      })
      return { acpSessionId, mcpConfigured: mcpServers.length > 0 }
    } catch {
      return undefined
    }
  }

  private async tryForkSession(
    parentAcpSessionId: string,
    cwd: string,
    mcpServers: ReadonlyArray<AcpMcpServer>,
  ): Promise<ActiveSession | undefined> {
    try {
      const response = asRecord(
        await this.request("session/fork", {
          sessionId: parentAcpSessionId,
          cwd,
          mcpServers,
        }),
      )
      const forkedId = readString(response?.sessionId)
      if (!forkedId) return undefined
      return { acpSessionId: forkedId, mcpConfigured: mcpServers.length > 0 }
    } catch {
      return undefined
    }
  }

  private registerSession(opencodeSessionId: string, session: ActiveSession): void {
    this.sessions.set(opencodeSessionId, session)
    this.acpToOpenCode.set(session.acpSessionId, opencodeSessionId)
  }

  private async applySessionSettings(
    session: ActiveSession,
    modelId: string,
    thoughtLevel: string | undefined,
    mode: string | undefined,
  ): Promise<void> {
    if (session.modelId !== modelId) {
      // Try set_config_option("model") first (supports base model IDs); fall back to session/set_model.
      const updated = await this.trySetConfigOption(session.acpSessionId, "model", modelId)
      if (!updated) {
        await this.request("session/set_model", {
          sessionId: session.acpSessionId,
          modelId,
        })
      }
      session.modelId = modelId
    }

    if (thoughtLevel && session.thoughtLevel !== thoughtLevel) {
      const updated = await this.trySetConfigOption(session.acpSessionId, "thought_level", thoughtLevel)
      if (updated) {
        session.thoughtLevel = thoughtLevel
      }
    }

    if (mode && session.mode !== mode) {
      const updated = await this.trySetConfigOption(session.acpSessionId, "mode", mode)
      if (!updated) {
        await this.request("session/set_mode", {
          sessionId: session.acpSessionId,
          modeId: mode,
        }).catch(() => undefined)
      }
      session.mode = mode
    }
  }

  private async trySetConfigOption(acpSessionId: string, configId: string, value: string): Promise<boolean> {
    try {
      await this.request("session/set_config_option", {
        sessionId: acpSessionId,
        configId,
        value,
      })
      return true
    } catch {
      return false
    }
  }

  private async closeAcpSessionQuietly(acpSessionId: string): Promise<void> {
    if (!this.proc || this.proc.exitCode !== null) return
    await this.request("session/close", { sessionId: acpSessionId }).catch(() => undefined)
  }

  private async ensureReady(): Promise<void> {
    if (this.disposed) throw new Error("Antigravity ACP runtime is disposed")
    if (this.proc && this.proc.exitCode === null && !this.starting) return
    if (this.starting) return this.starting

    this.starting = this.startProcess().finally(() => {
      this.starting = undefined
    })
    return this.starting
  }

  private async startProcess(): Promise<void> {
    const args = ["acp", ...(this.options.args ?? [])]
    if (this.options.autoApprove && !args.includes("--dangerously-skip-permissions")) {
      args.push("--dangerously-skip-permissions")
    }

    const proc = spawn(this.options.command, args, {
      cwd: this.options.cwd,
      stdio: ["pipe", "pipe", "pipe"],
    })
    this.proc = proc
    this.stderrTail.length = 0

    proc.stderr.setEncoding("utf8")
    proc.stderr.on("data", (chunk: string) => {
      for (const line of chunk.split(/\r?\n/)) {
        const trimmed = line.trim()
        if (!trimmed) continue
        this.stderrTail.push(trimmed)
        if (this.stderrTail.length > 30) this.stderrTail.shift()
      }
    })

    proc.on("error", (error) => {
      this.cleanupProcess(new Error(`Failed to start ${this.options.command} acp: ${error.message}`))
    })

    proc.on("exit", (code, signal) => {
      const detail = this.stderrTail.slice(-5).join(" | ")
      const reason = `Antigravity ACP exited (code=${code ?? "null"}, signal=${signal ?? "null"})${detail ? `: ${detail}` : ""}`
      this.cleanupProcess(new Error(reason))
    })

    this.rl = createInterface({ input: proc.stdout, crlfDelay: Infinity })
    this.rl.on("line", (line) => this.handleLine(line))

    await this.request("initialize", {
      protocolVersion: 1,
      clientInfo: {
        name: "opencode-antigravity-acp",
        version: "0.1.0",
      },
      clientCapabilities: {},
    })
  }

  private cleanupProcess(error: Error): void {
    this.rl?.close()
    this.rl = undefined
    this.proc = undefined
    this.sessions.clear()
    this.acpToOpenCode.clear()
    this.turnListeners.clear()

    for (const [, waiter] of this.pending) {
      waiter.reject(error)
    }
    this.pending.clear()
  }

  private handleLine(rawLine: string): void {
    const trimmed = rawLine.trim()
    if (!trimmed) return

    let parsed: unknown
    try {
      parsed = JSON.parse(trimmed)
    } catch {
      this.options.onError?.(`Ignoring non-JSON line from agy acp: ${trimmed.slice(0, 200)}`)
      return
    }

    const msg = asRecord(parsed)
    if (!msg) return

    const hasId = typeof msg.id === "number" || typeof msg.id === "string"
    const method = readString(msg.method)

    // Response to one of our outgoing requests.
    if (hasId && !method) {
      const id = Number(msg.id)
      const waiter = this.pending.get(id)
      if (!waiter) return
      this.pending.delete(id)

      const rpcError = asRecord(msg.error)
      if (rpcError) {
        const code = typeof rpcError.code === "number" ? rpcError.code : -1
        const message = readString(rpcError.message) ?? "Unknown ACP error"
        const hint = code === -32000 ? " Run `agy` or `agy acp --login` to authenticate." : ""
        waiter.reject(new Error(`Antigravity ACP error (${code}): ${message}${hint}`))
        return
      }
      waiter.resolve(msg.result)
      return
    }

    // Incoming server->client request (e.g. session/request_permission).
    if (hasId && method) {
      void this.handleServerRequest(msg.id as number | string, method, msg.params)
      return
    }

    // Notification (session/update).
    if (method === "session/update") {
      this.handleSessionUpdate(msg.params)
    }
  }

  private async handleServerRequest(id: number | string, method: string, params: unknown): Promise<void> {
    if (method === "session/request_permission") {
      const request = parsePermissionRequest(params, this.acpToOpenCode)
      if (!request) {
        this.sendRaw({ jsonrpc: "2.0", id, result: { outcome: { outcome: "cancelled" } } })
        return
      }

      try {
        let decision: AcpPermissionDecision
        if (this.options.autoApprove) {
          const allowOption = pickAutoApproveOption(request.options)
          decision = allowOption
            ? { outcome: "selected", optionId: allowOption.optionId }
            : { outcome: "cancelled" }
        } else if (this.options.onPermissionRequest) {
          decision = await this.options.onPermissionRequest(request)
        } else {
          decision = { outcome: "cancelled" }
        }
        this.sendRaw({ jsonrpc: "2.0", id, result: { outcome: decision } })
      } catch (error) {
        this.options.onError?.(`Permission handler failed: ${String(error)}`)
        this.sendRaw({ jsonrpc: "2.0", id, result: { outcome: { outcome: "cancelled" } } })
      }
      return
    }

    this.sendRaw({
      jsonrpc: "2.0",
      id,
      error: { code: -32601, message: `Unsupported client RPC method: ${method}` },
    })
  }

  private handleSessionUpdate(params: unknown): void {
    const record = asRecord(params)
    const sessionId = readString(record?.sessionId)
    const update = asRecord(record?.update)
    if (!sessionId || !update) return

    const updateType = readString(update.sessionUpdate)
    if (!updateType) return

    if (updateType === "usage_update") {
      const size = readNumber(update.size)
      if (size !== undefined && size > 0) this.lastContextWindow = size
      const used = readNumber(update.used)
      const meta = asRecord(asRecord(update._meta)?.antigravity)
      const turnUsage = parseUsage(meta?.turnUsage)
      this.turnListeners.get(sessionId)?.({ kind: "usage", used, size, turnUsage })
      return
    }

    const listener = this.turnListeners.get(sessionId)
    if (!listener) return

    if (updateType === "agent_message_chunk") {
      const text = extractChunkText(update.content)
      if (text) listener({ kind: "text", text, messageId: readString(update.messageId) })
      return
    }

    if (updateType === "agent_thought_chunk") {
      const text = extractChunkText(update.content)
      if (text) listener({ kind: "thought", text, messageId: readString(update.messageId) })
      return
    }

    if (updateType === "tool_call" || updateType === "tool_call_update") {
      const toolCallId = readString(update.toolCallId)
      if (!toolCallId) return
      listener({
        kind: updateType,
        call: {
          toolCallId,
          name: readString(update.name),
          title: readString(update.title),
          kind: readString(update.kind),
          status: readString(update.status),
          rawInput: update.rawInput,
          args: update.args,
          rawOutput: update.rawOutput,
          content: Array.isArray(update.content) ? update.content : undefined,
        },
      })
      return
    }

    if (updateType === "session_info_update") {
      const title = readString(update.title)
      if (title) listener({ kind: "title", title })
    }
  }

  private request(method: string, params: unknown): Promise<unknown> {
    if (!this.proc || this.proc.exitCode !== null) {
      return Promise.reject(new Error("Antigravity ACP process is not running"))
    }
    const id = this.nextId++
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject })
      this.sendRaw({ jsonrpc: "2.0", id, method, params })
    })
  }

  private notify(method: string, params: unknown): void {
    if (!this.proc || this.proc.exitCode !== null) return
    this.sendRaw({ jsonrpc: "2.0", method, params })
  }

  private sendRaw(payload: unknown): void {
    if (!this.proc || !this.proc.stdin.writable) return
    this.proc.stdin.write(`${JSON.stringify(payload)}\n`)
  }
}

function pickAutoApproveOption(options: ReadonlyArray<AcpPermissionOption>): AcpPermissionOption | undefined {
  return (
    options.find((opt) => opt.kind === "allow_once") ??
    options.find((opt) => opt.kind === "allow_always") ??
    options.find((opt) => /allow/i.test(opt.name)) ??
    options[0]
  )
}

function parsePermissionRequest(
  params: unknown,
  acpToOpenCode: ReadonlyMap<string, string>,
): AcpPermissionRequest | undefined {
  const record = asRecord(params)
  const acpSessionId = readString(record?.sessionId)
  if (!acpSessionId) return undefined

  const rawOptions = Array.isArray(record?.options) ? record.options : []
  const options: AcpPermissionOption[] = []
  for (const item of rawOptions) {
    const obj = asRecord(item)
    const optionId = readString(obj?.optionId)
    const name = readString(obj?.name)
    if (optionId && name) {
      options.push({ optionId, name, kind: readString(obj?.kind) })
    }
  }

  const tc = asRecord(record?.toolCall)
  return {
    acpSessionId,
    opencodeSessionId: acpToOpenCode.get(acpSessionId),
    toolCall: {
      toolCallId: readString(tc?.toolCallId),
      title: readString(tc?.title),
      name: readString(tc?.name),
      kind: readString(tc?.kind),
      rawInput: tc?.rawInput ?? tc?.args,
    },
    options,
  }
}

function parseAvailableModels(value: unknown): AcpAvailableModel[] {
  if (!Array.isArray(value)) return []
  const models: AcpAvailableModel[] = []
  for (const item of value) {
    const obj = asRecord(item)
    const modelId = readString(obj?.modelId)
    const name = readString(obj?.name)
    if (modelId && name) models.push({ modelId, name })
  }
  return models
}

function parseConfigOptions(value: unknown): AcpConfigOption[] {
  if (!Array.isArray(value)) return []
  const result: AcpConfigOption[] = []
  for (const item of value) {
    const obj = asRecord(item)
    const id = readString(obj?.id)
    const name = readString(obj?.name)
    if (!id || !name) continue
    const rawOpts = Array.isArray(obj?.options) ? obj.options : undefined
    const options: AcpConfigOptionValue[] | undefined = rawOpts
      ? rawOpts
          .map((opt) => asRecord(opt))
          .filter((opt): opt is Record<string, unknown> => opt !== undefined)
          .map((opt) => ({
            value: readString(opt.value) ?? "",
            name: readString(opt.name) ?? "",
            description: readString(opt.description),
          }))
          .filter((opt) => opt.value.length > 0 && opt.name.length > 0)
      : undefined
    result.push({
      id,
      name,
      category: readString(obj?.category),
      type: readString(obj?.type),
      currentValue: readString(obj?.currentValue),
      options,
    })
  }
  return result
}

function parseUsage(value: unknown): AcpUsage | undefined {
  const obj = asRecord(value)
  if (!obj) return undefined
  return {
    inputTokens: readNumber(obj.inputTokens),
    outputTokens: readNumber(obj.outputTokens),
    cachedReadTokens: readNumber(obj.cachedReadTokens),
    cachedWriteTokens: readNumber(obj.cachedWriteTokens),
    thoughtTokens: readNumber(obj.thoughtTokens),
    totalTokens: readNumber(obj.totalTokens),
  }
}

function extractChunkText(content: unknown): string {
  const obj = asRecord(content)
  if (!obj) return ""
  if (obj.type === "text" && typeof obj.text === "string") return obj.text
  return ""
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined
}

function readString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined
}

function readNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined
}
