// Generic MCP JSON-RPC 2.0 client supporting both stdio (child_process) and HTTP (Streamable HTTP / SSE).
import { spawn } from 'node:child_process'
import type { InboxSettings, InboxTicket, McpSourceConfig } from './protocol'
import { detectSignals, extractFilePaths, isExcludedTitle, resolveReason } from './scanner'

const DEFAULT_TIMEOUT_MS = 15000

interface JsonRpcResponse {
  jsonrpc?: string
  id?: number | string | null
  result?: unknown
  error?: { code?: number; message?: string; data?: unknown }
}

export interface McpToolDefinition {
  name: string
  description?: string
  inputSchema?: {
    type?: string
    properties?: Record<string, { type?: string; default?: unknown }>
    required?: string[]
  }
}

interface McpSessionHandle {
  request: (method: string, params?: Record<string, unknown>) => Promise<unknown>
  notify: (method: string, params?: Record<string, unknown>) => Promise<void> | void
  close: () => void
}

export function splitCommandLine(input: string): string[] {
  const args: string[] = []
  let current = ''
  let quote: '"' | "'" | null = null
  let escaped = false

  for (let i = 0; i < input.length; i++) {
    const ch = input[i]
    if (escaped) {
      current += ch
      escaped = false
      continue
    }
    if (ch === '\\' && quote !== "'") {
      escaped = true
      continue
    }
    if (quote) {
      if (ch === quote) {
        quote = null
      } else {
        current += ch
      }
      continue
    }
    if (ch === '"' || ch === "'") {
      quote = ch
      continue
    }
    if (/\s/.test(ch)) {
      if (current.length > 0) {
        args.push(current)
        current = ''
      }
      continue
    }
    current += ch
  }
  if (current.length > 0) {
    args.push(current)
  }
  return args
}

export function parseHeadersInput(raw?: string): Record<string, string> {
  const headers: Record<string, string> = {}
  const trimmed = (raw || '').trim()
  if (!trimmed) return headers

  if (trimmed.startsWith('{')) {
    try {
      const parsed = JSON.parse(trimmed) as Record<string, unknown>
      if (parsed && typeof parsed === 'object') {
        for (const [k, v] of Object.entries(parsed)) {
          if (typeof v === 'string' && k.trim()) {
            headers[k.trim()] = v.trim()
          }
        }
        return headers
      }
    } catch {
      // Fall through to line/token parsing
    }
  }

  const lines = trimmed.split(/\r?\n/).map((l) => l.trim()).filter(Boolean)
  for (const line of lines) {
    const colonIdx = line.indexOf(':')
    if (colonIdx > 0) {
      const key = line.slice(0, colonIdx).trim()
      const val = line.slice(colonIdx + 1).trim()
      if (key && val) {
        headers[key] = val
      }
    } else if (/^bearer\s+/i.test(line)) {
      headers['Authorization'] = line
    } else {
      headers['Authorization'] = `Bearer ${line}`
    }
  }
  return headers
}

export type ResolvedMcpTarget =
  | { transport: 'stdio'; command: string; args: string[] }
  | { transport: 'http'; url: string; headers: Record<string, string> }

export function resolveMcpTarget(config: McpSourceConfig): ResolvedMcpTarget {
  const extraHeaders = parseHeadersInput(config.headers)

  if (config.transport === 'http') {
    const url = (config.url || '').trim()
    if (!url) {
      throw new Error('MCP 服务地址 (URL) 不能为空')
    }
    return { transport: 'http', url, headers: extraHeaders }
  }

  const commandLine = (config.commandLine || '').trim()
  if (!commandLine) {
    throw new Error('MCP 启动命令不能为空')
  }

  if (commandLine.startsWith('{')) {
    let parsed: Record<string, unknown>
    try {
      parsed = JSON.parse(commandLine) as Record<string, unknown>
    } catch (err) {
      throw new Error(`MCP JSON 配置格式有误：${err instanceof Error ? err.message : String(err)}`)
    }

    let entry: Record<string, unknown> = parsed
    if (parsed.mcpServers && typeof parsed.mcpServers === 'object' && !Array.isArray(parsed.mcpServers)) {
      const servers = Object.values(parsed.mcpServers as Record<string, unknown>)
      const first = servers.find((s) => s && typeof s === 'object') as Record<string, unknown> | undefined
      if (first) entry = first
    }

    if (typeof entry.url === 'string' && entry.url.trim()) {
      const jsonHeaders =
        entry.headers && typeof entry.headers === 'object'
          ? parseHeadersInput(JSON.stringify(entry.headers))
          : {}
      return {
        transport: 'http',
        url: entry.url.trim(),
        headers: { ...jsonHeaders, ...extraHeaders }
      }
    }

    if (typeof entry.command === 'string' && entry.command.trim()) {
      const args = Array.isArray(entry.args)
        ? entry.args.filter((a): a is string => typeof a === 'string')
        : []
      return {
        transport: 'stdio',
        command: entry.command.trim(),
        args
      }
    }

    throw new Error('JSON 配置中未找到 command 或 url 字段')
  }

  const parts = splitCommandLine(commandLine)
  if (parts.length === 0) {
    throw new Error('MCP 启动命令不能为空')
  }
  return {
    transport: 'stdio',
    command: parts[0],
    args: parts.slice(1)
  }
}

function createStdioSession(command: string, args: string[], timeoutMs: number): McpSessionHandle {
  const child = spawn(command, args, {
    stdio: ['pipe', 'pipe', 'pipe']
  })

  let nextId = 1
  let stdoutBuffer = ''
  let stderrBuffer = ''
  let closed = false

  const pending = new Map<
    number,
    {
      resolve: (value: unknown) => void
      reject: (err: Error) => void
      timer: ReturnType<typeof setTimeout>
    }
  >()

  const failAll = (err: Error) => {
    for (const [id, entry] of pending.entries()) {
      clearTimeout(entry.timer)
      pending.delete(id)
      entry.reject(err)
    }
  }

  child.stderr.on('data', (chunk: Buffer) => {
    stderrBuffer += chunk.toString('utf8')
    if (stderrBuffer.length > 4096) {
      stderrBuffer = stderrBuffer.slice(-4096)
    }
  })

  child.stdout.on('data', (chunk: Buffer) => {
    stdoutBuffer += chunk.toString('utf8')
    let newlineIndex = stdoutBuffer.indexOf('\n')
    while (newlineIndex !== -1) {
      const line = stdoutBuffer.slice(0, newlineIndex).trim()
      stdoutBuffer = stdoutBuffer.slice(newlineIndex + 1)
      if (line) {
        try {
          const msg = JSON.parse(line) as JsonRpcResponse
          if (typeof msg.id === 'number' && pending.has(msg.id)) {
            const entry = pending.get(msg.id)!
            clearTimeout(entry.timer)
            pending.delete(msg.id)
            if (msg.error) {
              entry.reject(new Error(msg.error.message || `MCP 错误 (${msg.error.code ?? -1})`))
            } else {
              entry.resolve(msg.result)
            }
          }
        } catch {
          // Ignore non-JSON lines on stdout
        }
      }
      newlineIndex = stdoutBuffer.indexOf('\n')
    }
  })

  child.on('error', (err) => {
    closed = true
    failAll(new Error(`无法启动 MCP 服务 (${command}): ${err.message}`))
  })

  child.on('close', (code, signal) => {
    closed = true
    const detail = stderrBuffer.trim() ? `: ${stderrBuffer.trim()}` : ''
    failAll(new Error(`MCP 进程已退出 (code=${code ?? 'null'}, signal=${signal ?? 'none'})${detail}`))
  })

  const close = () => {
    if (closed) return
    closed = true
    for (const entry of pending.values()) {
      clearTimeout(entry.timer)
    }
    pending.clear()
    try {
      child.stdin.end()
    } catch {
      // ignore
    }
    try {
      child.kill()
    } catch {
      // ignore
    }
  }

  const request = (method: string, params?: Record<string, unknown>): Promise<unknown> => {
    if (closed) {
      return Promise.reject(new Error('MCP 连接已关闭'))
    }
    const id = nextId++
    return new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id)
        close()
        reject(new Error(`MCP 请求超时 (${method}, ${timeoutMs}ms)`))
      }, timeoutMs)

      pending.set(id, { resolve, reject, timer })
      const payload = JSON.stringify({
        jsonrpc: '2.0',
        id,
        method,
        params: params ?? {}
      })
      try {
        child.stdin.write(`${payload}\n`)
      } catch (err) {
        clearTimeout(timer)
        pending.delete(id)
        reject(err instanceof Error ? err : new Error(String(err)))
      }
    })
  }

  const notify = (method: string, params?: Record<string, unknown>) => {
    if (closed) return
    const payload = JSON.stringify({
      jsonrpc: '2.0',
      method,
      params: params ?? {}
    })
    try {
      child.stdin.write(`${payload}\n`)
    } catch {
      // ignore
    }
  }

  return { request, notify, close }
}

function parseSseJsonRpc(bodyText: string, requestId: number): JsonRpcResponse | null {
  const events = bodyText.split(/\r?\n\r?\n/)
  let fallback: JsonRpcResponse | null = null

  for (const event of events) {
    const dataLines = event
      .split(/\r?\n/)
      .filter((line) => line.startsWith('data:'))
      .map((line) => line.slice(5).trim())
    if (dataLines.length === 0) continue

    const rawData = dataLines.join('\n')
    if (!rawData || rawData === '[DONE]') continue
    try {
      const parsed = JSON.parse(rawData) as JsonRpcResponse
      if (parsed.id === requestId) return parsed
      if (parsed.result !== undefined || parsed.error !== undefined) {
        fallback = parsed
      }
    } catch {
      // Ignore non-JSON SSE chunks
    }
  }
  return fallback
}

function createHttpSession(
  url: string,
  extraHeaders: Record<string, string>,
  timeoutMs: number
): McpSessionHandle {
  let nextId = 1
  let sessionId: string | null = null

  const postMessage = async (
    payload: Record<string, unknown>,
    expectResponse: boolean
  ): Promise<unknown> => {
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      ...extraHeaders
    }
    if (sessionId) {
      headers['mcp-session-id'] = sessionId
    }

    const res = await fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(timeoutMs)
    })

    const nextSessionId = res.headers.get('mcp-session-id')
    if (nextSessionId) {
      sessionId = nextSessionId
    }

    const text = await res.text()
    if (!res.ok) {
      throw new Error(`MCP HTTP 请求失败 (${res.status}): ${text.trim() || res.statusText}`)
    }
    if (!expectResponse || res.status === 202 || !text.trim()) {
      return undefined
    }

    const contentType = (res.headers.get('content-type') || '').toLowerCase()
    const rpc = contentType.includes('text/event-stream')
      ? parseSseJsonRpc(text, payload.id as number)
      : (JSON.parse(text) as JsonRpcResponse)

    if (!rpc) {
      throw new Error('MCP HTTP 未返回有效的 JSON-RPC 响应')
    }
    if (rpc.error) {
      throw new Error(rpc.error.message || `MCP 错误 (${rpc.error.code ?? -1})`)
    }
    return rpc.result
  }

  return {
    request: (method, params) => {
      const id = nextId++
      return postMessage(
        {
          jsonrpc: '2.0',
          id,
          method,
          params: params ?? {}
        },
        true
      )
    },
    notify: async (method, params) => {
      try {
        await postMessage(
          {
            jsonrpc: '2.0',
            method,
            params: params ?? {}
          },
          false
        )
      } catch {
        // Best-effort notification for servers that don't handle notifications over POST
      }
    },
    close: () => {
      // HTTP transport is stateless per request
    }
  }
}

async function withMcpClient<T>(
  config: McpSourceConfig,
  fn: (session: McpSessionHandle) => Promise<T>,
  timeoutMs: number = DEFAULT_TIMEOUT_MS
): Promise<T> {
  const target = resolveMcpTarget(config)
  const session =
    target.transport === 'http'
      ? createHttpSession(target.url, target.headers, timeoutMs)
      : createStdioSession(target.command, target.args, timeoutMs)

  try {
    await session.request('initialize', {
      protocolVersion: '2024-11-05',
      capabilities: {},
      clientInfo: { name: 'orca-agent-inbox', version: '0.1.0' }
    })
    await session.notify('notifications/initialized', {})
    return await fn(session)
  } finally {
    session.close()
  }
}

async function fetchToolDefsFromSession(session: McpSessionHandle): Promise<McpToolDefinition[]> {
  const res = (await session.request('tools/list', {})) as {
    tools?: Array<{
      name?: string
      description?: string
      inputSchema?: McpToolDefinition['inputSchema']
    }>
  }
  const tools = Array.isArray(res?.tools) ? res.tools : []
  return tools
    .filter((t): t is McpToolDefinition => Boolean(t) && typeof t.name === 'string' && t.name.trim().length > 0)
    .map((t) => ({
      name: t.name.trim(),
      description: typeof t.description === 'string' ? t.description : undefined,
      inputSchema: t.inputSchema
    }))
}

export function selectSessionTool(tools: McpToolDefinition[]): McpToolDefinition | null {
  if (tools.length === 0) return null
  const matchers = [
    /search_sessions/i,
    /list_sessions/i,
    /sessions/i,
    /chats/i,
    /search|list/i
  ]
  for (const re of matchers) {
    const found = tools.find((t) => re.test(t.name))
    if (found) return found
  }
  return tools[0]
}

export function buildDefaultToolArgs(
  tool: McpToolDefinition,
  limit: number = 20
): Record<string, unknown> {
  const args: Record<string, unknown> = {}
  const schema = tool.inputSchema
  const props = schema?.properties && typeof schema.properties === 'object' ? schema.properties : {}
  const required = Array.isArray(schema?.required) ? schema.required : []

  const safeLimit = Number.isFinite(limit) && limit >= 1 ? Math.floor(limit) : 20

  for (const limitKey of ['limit', 'max_results', 'count']) {
    if (limitKey in props) {
      args[limitKey] = safeLimit
    }
  }

  for (const key of required) {
    if (key in args) continue
    const prop = props[key]
    if (prop && prop.default !== undefined) {
      args[key] = prop.default
      continue
    }
    const type = prop?.type
    if (type === 'number' || type === 'integer') {
      args[key] = safeLimit
    } else if (type === 'boolean') {
      args[key] = false
    } else if (type === 'array') {
      args[key] = []
    } else if (/query|q|keyword|search/i.test(key)) {
      args[key] = ' '
    } else {
      args[key] = ''
    }
  }

  return args
}

export async function listToolDefs(
  config: McpSourceConfig,
  timeoutMs: number = DEFAULT_TIMEOUT_MS
): Promise<McpToolDefinition[]> {
  return withMcpClient(config, fetchToolDefsFromSession, timeoutMs)
}

export async function listTools(
  config: McpSourceConfig,
  timeoutMs: number = DEFAULT_TIMEOUT_MS
): Promise<string[]> {
  const defs = await listToolDefs(config, timeoutMs)
  return defs.map((t) => t.name)
}

export async function callTool(
  config: McpSourceConfig,
  toolName: string,
  args: Record<string, unknown>,
  timeoutMs: number = DEFAULT_TIMEOUT_MS
): Promise<unknown> {
  return withMcpClient(
    config,
    async (session) => {
      return session.request('tools/call', {
        name: toolName,
        arguments: args
      })
    },
    timeoutMs
  )
}

function parseTimestamp(raw: unknown, fallbackMs: number): number {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
    return raw < 1e12 ? raw * 1000 : raw
  }
  if (typeof raw === 'string' && raw.trim()) {
    const parsed = Date.parse(raw)
    if (Number.isFinite(parsed) && parsed > 0) return parsed
  }
  return fallbackMs
}

function normalizeMcpItem(
  item: Record<string, unknown>,
  index: number,
  nowMs: number
): Partial<InboxTicket> {
  const rawKey =
    (typeof item.key === 'string' && item.key) ||
    (typeof item.session_id === 'string' && `mcp:${item.session_id}`) ||
    (typeof item.sessionId === 'string' && `mcp:${item.sessionId}`) ||
    (typeof item.id === 'string' && `mcp:${item.id}`) ||
    `mcp:item_${index}`

  const title =
    (typeof item.title === 'string' && item.title.trim()) ||
    (typeof item.name === 'string' && item.name.trim()) ||
    (typeof item.subject === 'string' && item.subject.trim()) ||
    '外部会话'

  const summary =
    (typeof item.summary === 'string' && item.summary.trim()) ||
    (typeof item.snippet === 'string' && item.snippet.trim()) ||
    (typeof item.last_said === 'string' && item.last_said.trim()) ||
    (typeof item.lastSaid === 'string' && item.lastSaid.trim()) ||
    (typeof item.text === 'string' && item.text.trim()) ||
    title

  const lastActivityAt = parseTimestamp(
    item.last_activity_at ?? item.lastActivityAt ?? item.updated_at ?? item.updatedAt,
    nowMs
  )

  const silenceMinutes =
    typeof item.silence_minutes === 'number' && Number.isFinite(item.silence_minutes)
      ? Math.max(0, Math.floor(item.silence_minutes))
      : Math.max(0, Math.floor((nowMs - lastActivityAt) / 60000))

  const itemFiles = Array.isArray(item.files)
    ? item.files.filter((f): f is string => typeof f === 'string' && f.trim().length > 0)
    : []
  const extractedFiles = extractFilePaths(summary)
  const files = Array.from(new Set([...itemFiles, ...extractedFiles]))
  const signals = detectSignals(summary)

  return {
    key: rawKey,
    source: 'external',
    bot: null,
    session_id:
      (typeof item.session_id === 'string' && item.session_id) ||
      (typeof item.sessionId === 'string' && item.sessionId) ||
      (typeof item.id === 'string' && item.id) ||
      null,
    workspace_path:
      (typeof item.workspace_path === 'string' && item.workspace_path) ||
      (typeof item.workspacePath === 'string' && item.workspacePath) ||
      (typeof item.cwd === 'string' && item.cwd) ||
      null,
    title,
    summary: summary.slice(0, 240),
    reason: resolveReason(files.length, signals.hasQuestion),
    files,
    last_said: summary,
    last_activity_at: lastActivityAt,
    silence_minutes: silenceMinutes
  }
}

export function normalizeMcpToolResult(
  result: unknown,
  settings: InboxSettings,
  nowMs: number = Date.now()
): Partial<InboxTicket>[] {
  if (!result || typeof result !== 'object') return []
  const obj = result as Record<string, unknown>
  const structured = obj.structuredContent as Record<string, unknown> | undefined

  let rawItems: unknown[] = []
  if (Array.isArray(structured?.sessions)) {
    rawItems = structured.sessions
  } else if (Array.isArray(obj.sessions)) {
    rawItems = obj.sessions
  } else if (Array.isArray(obj.items)) {
    rawItems = obj.items
  } else if (Array.isArray(obj.content)) {
    const texts = obj.content
      .filter(
        (c): c is { type?: string; text?: string } =>
          Boolean(c) && typeof c === 'object' && typeof (c as { text?: unknown }).text === 'string'
      )
      .map((c) => c.text!.trim())
      .filter(Boolean)

    for (const text of texts) {
      try {
        const parsed = JSON.parse(text) as unknown
        if (Array.isArray(parsed)) {
          rawItems.push(...parsed)
        } else if (parsed && typeof parsed === 'object') {
          const p = parsed as Record<string, unknown>
          if (Array.isArray(p.sessions)) rawItems.push(...p.sessions)
          else if (Array.isArray(p.items)) rawItems.push(...p.items)
          else if (Array.isArray(p.results)) rawItems.push(...p.results)
          else rawItems.push(p)
        }
      } catch {
        const lines = text
          .split(/\r?\n/)
          .map((l) => l.trim())
          .filter(Boolean)
        const bulletLines = lines.filter((l) => /^([-*]|\d+\.|#{1,3})\s+/.test(l))
        if (bulletLines.length > 0) {
          for (const line of bulletLines) {
            const cleanLine = line.replace(/^([-*]|\d+\.|#{1,3})\s+/, '').trim()
            if (cleanLine) {
              rawItems.push({
                id: `text_${rawItems.length}`,
                title: cleanLine.slice(0, 60),
                summary: cleanLine
              })
            }
          }
        } else if (text.length > 0) {
          rawItems.push({
            id: `text_${rawItems.length}`,
            title: lines[0].slice(0, 60),
            summary: text
          })
        }
      }
    }
  }

  const candidates: Partial<InboxTicket>[] = []
  for (let i = 0; i < rawItems.length; i++) {
    const raw = rawItems[i]
    if (!raw || typeof raw !== 'object') continue
    const normalized = normalizeMcpItem(raw as Record<string, unknown>, i, nowMs)
    if (normalized.title && isExcludedTitle(normalized.title, settings.excludeTitleKeywords)) {
      continue
    }
    candidates.push(normalized)
  }
  return candidates
}

export async function scanMcpSource(
  config: McpSourceConfig,
  settings: InboxSettings,
  timeoutMs: number = DEFAULT_TIMEOUT_MS,
  nowMs: number = Date.now()
): Promise<Partial<InboxTicket>[]> {
  const result = await withMcpClient(
    config,
    async (session) => {
      const tools = await fetchToolDefsFromSession(session)
      const selected = selectSessionTool(tools)
      if (!selected) {
        throw new Error('MCP 服务未提供任何可用工具')
      }
      const args = buildDefaultToolArgs(selected, config.limit || 20)
      return session.request('tools/call', {
        name: selected.name,
        arguments: args
      })
    },
    timeoutMs
  )
  return normalizeMcpToolResult(result, settings, nowMs)
}
