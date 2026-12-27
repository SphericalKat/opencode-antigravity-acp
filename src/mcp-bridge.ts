import { randomBytes } from "node:crypto"
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http"
import type { AddressInfo } from "node:net"
import type { Plugin } from "@opencode/plugin"
import type { AcpMcpServer } from "./acp.js"

export type BridgeToolsMode = "custom" | "all" | "none"

export interface OpenCodeMcpBridgeOptions {
  readonly listTools: Plugin.Context["tool"]["list"]
  readonly mode: BridgeToolsMode
  readonly includeTools?: ReadonlyArray<string>
  readonly excludeTools?: ReadonlyArray<string>
  readonly serverName?: string
}

type RegisteredTool = Awaited<ReturnType<Plugin.Context["tool"]["list"]>>[number]

// Built-in OpenCode coding tools that duplicate Antigravity's native file, shell, search, and subagent tools.
const BUILTIN_OPENCODE_TOOLS = new Set([
  "read",
  "write",
  "edit",
  "multiedit",
  "patch",
  "apply_patch",
  "bash",
  "shell",
  "glob",
  "grep",
  "list",
  "ls",
  "webfetch",
  "websearch",
  "todowrite",
  "todoread",
  "task",
  "question",
  "skill",
  "lsp",
  "batch",
  "codesearch",
  "plan_enter",
  "plan_exit",
  "invalid",
])

export class OpenCodeMcpBridge {
  private server: Server | undefined
  private url: string | undefined
  private readonly token = randomBytes(24).toString("hex")
  private readonly serverName: string

  constructor(private readonly options: OpenCodeMcpBridgeOptions) {
    this.serverName = options.serverName ?? "opencode-tools"
  }

  async start(): Promise<void> {
    if (this.options.mode === "none" || this.server) return

    const server = createServer((req, res) => {
      void this.handleHttp(req, res)
    })

    await new Promise<void>((resolve, reject) => {
      server.once("error", reject)
      server.listen(0, "127.0.0.1", () => {
        server.off("error", reject)
        resolve()
      })
    })

    const address = server.address() as AddressInfo | null
    if (!address) {
      server.close()
      throw new Error("Failed to bind local MCP bridge server")
    }
    this.server = server
    this.url = `http://127.0.0.1:${address.port}/mcp`
  }

  async getAcpMcpServers(opencodeSessionId?: string): Promise<AcpMcpServer[]> {
    if (this.options.mode === "none") return []
    if (!this.url) await this.start()
    if (!this.url) return []

    const eligible = await this.getEligibleTools()
    if (eligible.length === 0) return []

    const headers: Array<{ name: string; value: string }> = [
      { name: "Authorization", value: `Bearer ${this.token}` },
    ]
    if (opencodeSessionId) {
      headers.push({ name: "x-opencode-session-id", value: opencodeSessionId })
    }

    return [
      {
        type: "http",
        name: this.serverName,
        url: this.url,
        headers,
      },
    ]
  }

  async stop(): Promise<void> {
    const server = this.server
    this.server = undefined
    this.url = undefined
    if (!server) return
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }

  private async getEligibleTools(): Promise<RegisteredTool[]> {
    const all = await this.options.listTools()
    const includeSet = this.options.includeTools ? new Set(this.options.includeTools) : undefined
    const excludeSet = this.options.excludeTools ? new Set(this.options.excludeTools) : undefined

    return all.filter((tool) => {
      const name = tool.id || tool.name
      if (excludeSet?.has(name) || excludeSet?.has(tool.name)) return false
      if (includeSet && includeSet.size > 0) {
        return includeSet.has(name) || includeSet.has(tool.name)
      }
      if (this.options.mode === "all") return true
      return !BUILTIN_OPENCODE_TOOLS.has(name) && !BUILTIN_OPENCODE_TOOLS.has(tool.name)
    })
  }

  private async handleHttp(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (req.url !== "/mcp") {
      res.writeHead(404).end("Not found")
      return
    }

    const auth = req.headers.authorization
    if (auth !== `Bearer ${this.token}`) {
      res.writeHead(401).end("Unauthorized")
      return
    }

    if (req.method === "DELETE") {
      res.writeHead(200).end()
      return
    }

    if (req.method !== "POST") {
      res.writeHead(405, { Allow: "POST, DELETE" }).end("Method not allowed")
      return
    }

    const rawBody = await readBody(req)
    let payload: unknown
    try {
      payload = JSON.parse(rawBody)
    } catch {
      sendJson(res, 400, { jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } })
      return
    }

    if (typeof payload !== "object" || payload === null || Array.isArray(payload)) {
      sendJson(res, 400, { jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid request" } })
      return
    }

    const msg = payload as Record<string, unknown>
    const id = msg.id
    const method = typeof msg.method === "string" ? msg.method : undefined

    // JSON-RPC notifications have no id and receive 202 Accepted.
    if (id === undefined) {
      res.writeHead(202).end()
      return
    }

    if (!method) {
      sendJson(res, 200, { jsonrpc: "2.0", id, error: { code: -32600, message: "Missing method" } })
      return
    }

    const sessionHeader = req.headers["x-opencode-session-id"]
    const sessionId = typeof sessionHeader === "string" ? sessionHeader : ""
    const abortController = new AbortController()
    res.on("close", () => {
      if (!res.writableEnded) abortController.abort()
    })

    try {
      const result = await this.dispatchRpc(method, msg.params, sessionId, abortController.signal)
      sendJson(res, 200, { jsonrpc: "2.0", id, result })
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      sendJson(res, 200, { jsonrpc: "2.0", id, error: { code: -32603, message } })
    }
  }

  private async dispatchRpc(
    method: string,
    params: unknown,
    sessionId: string,
    signal: AbortSignal,
  ): Promise<unknown> {
    if (method === "initialize") {
      return {
        protocolVersion: "2025-03-26",
        capabilities: { tools: {} },
        serverInfo: { name: this.serverName, version: "0.1.0" },
      }
    }

    if (method === "ping") {
      return {}
    }

    if (method === "tools/list") {
      const tools = await this.getEligibleTools()
      return {
        tools: tools.map((tool) => ({
          name: tool.id || tool.name,
          description: tool.description,
          inputSchema: extractJsonSchema(tool.input),
        })),
      }
    }

    if (method === "tools/call") {
      const record = typeof params === "object" && params !== null ? (params as Record<string, unknown>) : {}
      const name = typeof record.name === "string" ? record.name : ""
      const args = record.arguments ?? {}

      const tools = await this.getEligibleTools()
      const tool = tools.find((entry) => entry.id === name || entry.name === name)
      if (!tool) {
        return {
          content: [{ type: "text", text: `Tool not found or not bridged: ${name}` }],
          isError: true,
        }
      }

      try {
        // Provide a minimal ToolContext matching OpenCode's plugin ToolContext interface.
        const toolContext = {
          sessionID: sessionId as never,
          agent: "antigravity" as never,
          messageID: `mcp_${Date.now()}` as never,
          id: `call_${randomBytes(6).toString("hex")}` as never,
          signal,
          progress: async () => undefined,
          tool: {
            call: async () => {
              throw new Error("Nested OpenCode tool calls are not supported inside the Antigravity MCP bridge")
            },
          },
        }
        const result = await tool.execute(args, toolContext as never)
        return formatToolResult(result)
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        return {
          content: [{ type: "text", text: message }],
          isError: true,
        }
      }
    }

    throw new Error(`Unsupported MCP method: ${method}`)
  }
}

function formatToolResult(result: unknown): { content: Array<{ type: "text"; text: string }>; isError?: boolean } {
  if (typeof result !== "object" || result === null) {
    return { content: [{ type: "text", text: result === undefined ? "" : String(result) }] }
  }

  const record = result as { content?: unknown; output?: unknown }
  if (typeof record.content === "string") {
    return { content: [{ type: "text", text: record.content }] }
  }

  if (Array.isArray(record.content)) {
    const blocks: Array<{ type: "text"; text: string }> = []
    for (const part of record.content) {
      if (typeof part === "object" && part !== null && (part as { type?: unknown }).type === "text") {
        const text = (part as { text?: unknown }).text
        if (typeof text === "string") blocks.push({ type: "text", text })
      } else {
        blocks.push({ type: "text", text: JSON.stringify(part) })
      }
    }
    if (blocks.length > 0) return { content: blocks }
  }

  if (record.output !== undefined) {
    const text = typeof record.output === "string" ? record.output : JSON.stringify(record.output, null, 2)
    return { content: [{ type: "text", text }] }
  }

  return { content: [{ type: "text", text: JSON.stringify(result) }] }
}

function extractJsonSchema(schema: unknown): Record<string, unknown> {
  if (typeof schema === "object" && schema !== null) {
    const obj = schema as Record<string, unknown>
    // Already a plain JSON Schema object.
    if ("type" in obj || "properties" in obj || "$schema" in obj) {
      return obj.type ? obj : { type: "object", ...obj }
    }
    // Standard JSON Schema (e.g. Zod v4 / Valibot).
    const standard = obj["~standard"] as { jsonSchema?: { input?: (opts: { target: string }) => unknown } } | undefined
    if (typeof standard?.jsonSchema?.input === "function") {
      try {
        const generated = standard.jsonSchema.input({ target: "draft-2020-12" })
        if (typeof generated === "object" && generated !== null) {
          return generated as Record<string, unknown>
        }
      } catch {
        // Fall through to permissive object schema.
      }
    }
  }
  return { type: "object", additionalProperties: true }
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    req.on("data", (chunk: Buffer) => chunks.push(chunk))
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")))
    req.on("error", reject)
  })
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const encoded = JSON.stringify(body)
  res.writeHead(status, {
    "Content-Type": "application/json",
    "Content-Length": Buffer.byteLength(encoded),
  })
  res.end(encoded)
}
