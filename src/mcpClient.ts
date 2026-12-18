// Generic MCP JSON-RPC 2.0 over stdio client using only Node.js built-in child_process.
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

interface McpSessionHandle {
  request: (method: string, params?: Record<string, unknown>) => Promise<unknown>
  notify: (method: string, params?: Record<string, unknown>) => void
  close: () => void
}

function createMcpSession(config: McpSourceConfig, timeoutMs: number): McpSessionHandle {
  const command = config.command.trim()
  if (!command) {
    throw new Error('MCP 启动命令不能为空')
  }

  const args = Array.isArray(config.args) ? config.args.filter((a) => typeof a === 'string' && a.length > 0) : []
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
          // Ignore non-JSON lines on stdout (e.g. startup logs)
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

async function withMcpClient<T>(
  config: McpSourceConfig,
  fn: (session: McpSessionHandle) => Promise<T>,
  timeoutMs: number = DEFAULT_TIMEOUT_MS
): Promise<T> {
  const session = createMcpSession(config, timeoutMs)
  try {
    await session.request('initialize', {
      protocolVersion: '2024-11-05',
      capabilities: {},
      clientInfo: { name: 'orca-agent-inbox', version: '0.1.0' }
    })
    session.notify('notifications/initialized', {})
    return await fn(session)
  } finally {
    session.close()
  }
}

export async function listTools(
  config: McpSourceConfig,
  timeoutMs: number = DEFAULT_TIMEOUT_MS
): Promise<string[]> {
  return withMcpClient(
    config,
    async (session) => {
      const res = (await session.request('tools/list', {})) as {
        tools?: Array<{ name?: string }>
      }
      const tools = Array.isArray(res?.tools) ? res.tools : []
      return tools
        .map((t) => (typeof t?.name === 'string' ? t.name.trim() : ''))
        .filter((name) => name.length > 0)
    },
    timeoutMs
  )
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
        // Parse Markdown / plain text lines into session items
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
  const toolName = config.searchToolName.trim() || 'search_sessions'
  const query = config.searchQuery.trim() || 'session'
  const limit = Number.isFinite(config.limit) && config.limit > 0 ? config.limit : 20
  const result = await callTool(config, toolName, { query, limit }, timeoutMs)
  return normalizeMcpToolResult(result, settings, nowMs)
}
