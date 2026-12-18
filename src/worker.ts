// Worker for orca-agent-inbox: manages ~/.orca/inbox/tickets.json, ~/.orca/inbox/settings.json,
// `orca bot list`, file opening, reply/handoff dispatch, status updates, and native/MCP scanning.
import { execFile, spawn } from 'node:child_process'
import { mkdir, readFile, rename, stat, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import type { OrcaWorkerApi } from 'orca/worker'
import { listToolDefs, resolveMcpTarget, scanMcpSource, selectSessionTool } from './mcpClient'
import type {
  BotInfo,
  DataSourceMode,
  InboxSettings,
  InboxTicket,
  McpSourceConfig,
  McpTransport,
  OpenFileResult,
  RunScanResult,
  SaveSettingsResult,
  SendReplyResult,
  TestMcpResult,
  TicketsFile,
  UpdateStatusResult
} from './protocol'
import { parseBotListOutput, scanOrcaNative, type NativeScanResult } from './scanner'

export { parseBotListOutput }

const execFileAsync = promisify(execFile)

export interface WorkerDeps {
  ticketsPath: string
  settingsPath: string
  execOrca: (args: string[]) => Promise<{ stdout: string; stderr: string }>
  openPath: (targetPath: string) => Promise<void>
  copyToClipboard: (text: string) => Promise<void>
  scanOrcaNative: (settings: InboxSettings) => Promise<NativeScanResult>
  scanMcp: (settings: InboxSettings) => Promise<Partial<InboxTicket>[]>
  testMcp: (config: McpSourceConfig) => Promise<TestMcpResult>
}

export function defaultTicketsPath(): string {
  return process.env.ORCA_INBOX_TICKETS_PATH || path.join(os.homedir(), '.orca', 'inbox', 'tickets.json')
}

export function defaultSettingsPath(): string {
  return process.env.ORCA_INBOX_SETTINGS_PATH || path.join(os.homedir(), '.orca', 'inbox', 'settings.json')
}

export function defaultSettings(): InboxSettings {
  return {
    sourceMode: 'orca_native',
    silenceMinutes: 20,
    activeWindowHours: 48,
    excludeTitleKeywords: ['巡检', 'patrol', 'heartbeat'],
    mcp: {
      enabled: false,
      transport: 'stdio',
      commandLine: '',
      url: '',
      headers: '',
      limit: 20
    }
  }
}

export function normalizeSettings(raw?: Partial<InboxSettings> | null): InboxSettings {
  const base = defaultSettings()
  if (!raw || typeof raw !== 'object') return base

  const sourceMode: DataSourceMode =
    raw.sourceMode === 'mcp' || raw.sourceMode === 'both' ? raw.sourceMode : 'orca_native'

  const silenceMinutes =
    typeof raw.silenceMinutes === 'number' && Number.isFinite(raw.silenceMinutes) && raw.silenceMinutes >= 0
      ? Math.floor(raw.silenceMinutes)
      : base.silenceMinutes

  const activeWindowHours =
    typeof raw.activeWindowHours === 'number' &&
    Number.isFinite(raw.activeWindowHours) &&
    raw.activeWindowHours >= 1
      ? Math.floor(raw.activeWindowHours)
      : base.activeWindowHours

  const excludeTitleKeywords = Array.isArray(raw.excludeTitleKeywords)
    ? raw.excludeTitleKeywords
        .filter((k): k is string => typeof k === 'string')
        .map((k) => k.trim())
        .filter(Boolean)
    : base.excludeTitleKeywords

  const rawMcp =
    raw.mcp && typeof raw.mcp === 'object'
      ? (raw.mcp as Partial<McpSourceConfig> & { command?: string; args?: string[] })
      : ({} as Partial<McpSourceConfig> & { command?: string; args?: string[] })

  const transport: McpTransport = rawMcp.transport === 'http' ? 'http' : 'stdio'
  // Migrate legacy { command, args } if present in an older settings.json
  const legacyCommandLine =
    typeof rawMcp.command === 'string' && rawMcp.command.trim()
      ? [rawMcp.command.trim(), ...(Array.isArray(rawMcp.args) ? rawMcp.args : [])].join(' ')
      : ''

  const mcp: McpSourceConfig = {
    enabled: typeof rawMcp.enabled === 'boolean' ? rawMcp.enabled : sourceMode !== 'orca_native',
    transport,
    commandLine:
      typeof rawMcp.commandLine === 'string' ? rawMcp.commandLine.trim() : legacyCommandLine,
    url: typeof rawMcp.url === 'string' ? rawMcp.url.trim() : base.mcp.url,
    headers: typeof rawMcp.headers === 'string' ? rawMcp.headers.trim() : base.mcp.headers,
    limit:
      typeof rawMcp.limit === 'number' && Number.isFinite(rawMcp.limit) && rawMcp.limit >= 1
        ? Math.floor(rawMcp.limit)
        : base.mcp.limit
  }

  return {
    sourceMode,
    silenceMinutes,
    activeWindowHours,
    excludeTitleKeywords,
    mcp
  }
}

function spawnClipboardCommand(cmd: string, args: string[], text: string): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const child = spawn(cmd, args, { stdio: ['pipe', 'ignore', 'pipe'] })
    let stderr = ''
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString()
    })
    child.on('error', reject)
    child.on('close', (code) => {
      if (code === 0) resolve()
      else reject(new Error(stderr.trim() || `${cmd} exited with code ${code}`))
    })
    child.stdin.write(text)
    child.stdin.end()
  })
}

export async function copyToClipboardCrossPlatform(text: string): Promise<void> {
  if (process.platform === 'darwin') {
    await spawnClipboardCommand('pbcopy', [], text)
    return
  }
  if (process.platform === 'win32') {
    await spawnClipboardCommand('clip', [], text)
    return
  }
  const linuxCandidates: Array<[string, string[]]> = [
    ['wl-copy', []],
    ['xclip', ['-selection', 'clipboard']],
    ['xsel', ['--clipboard', '--input']]
  ]
  let lastError: unknown = null
  for (const [cmd, args] of linuxCandidates) {
    try {
      await spawnClipboardCommand(cmd, args, text)
      return
    } catch (err) {
      lastError = err
    }
  }
  throw lastError instanceof Error
    ? lastError
    : new Error('未找到可用的剪贴板工具（请安装 wl-copy 或 xclip）')
}

function defaultDeps(): WorkerDeps {
  const execOrca: WorkerDeps['execOrca'] = async (args) => {
    const bin = process.env.ORCA_CLI_COMMAND || 'orca'
    const { stdout, stderr } = await execFileAsync(bin, args, {
      timeout: 15000,
      maxBuffer: 4 * 1024 * 1024
    })
    return { stdout, stderr }
  }

  return {
    ticketsPath: defaultTicketsPath(),
    settingsPath: defaultSettingsPath(),
    execOrca,
    openPath: async (targetPath) => {
      if (process.platform === 'darwin') {
        await execFileAsync('open', [targetPath], { timeout: 10000 })
      } else if (process.platform === 'win32') {
        await execFileAsync('cmd', ['/c', 'start', '', targetPath], { timeout: 10000 })
      } else {
        await execFileAsync('xdg-open', [targetPath], { timeout: 10000 })
      }
    },
    copyToClipboard: copyToClipboardCrossPlatform,
    scanOrcaNative: (settings) => scanOrcaNative(execOrca, settings),
    scanMcp: (settings) => scanMcpSource(settings.mcp, settings),
    testMcp: async (config) => {
      try {
        const defs = await listToolDefs(config)
        const tools = defs.map((t) => t.name)
        const selected = selectSessionTool(defs)
        return {
          ok: true,
          tools,
          selectedTool: selected?.name ?? null,
          message:
            tools.length > 0
              ? `连接成功，发现 ${tools.length} 个工具${selected ? `（将自动使用 ${selected.name}）` : ''}`
              : '连接成功，但未返回任何工具'
        }
      } catch (err) {
        return {
          ok: false,
          tools: [],
          selectedTool: null,
          message: err instanceof Error ? err.message : String(err)
        }
      }
    }
  }
}

export function expandHomePath(inputPath: string): string {
  if (inputPath === '~') return os.homedir()
  if (inputPath.startsWith('~/')) return path.join(os.homedir(), inputPath.slice(2))
  return inputPath
}

function normalizeTicket(key: string, raw: Partial<InboxTicket>): InboxTicket {
  return {
    key: raw.key || key,
    source: raw.source === 'worktree' || raw.source === 'external' ? raw.source : 'bot_chat',
    bot: raw.bot ?? null,
    chat_id: raw.chat_id ?? null,
    session_id: raw.session_id ?? null,
    workspace_path: raw.workspace_path ?? null,
    title: raw.title || '(未命名工单)',
    summary: raw.summary || raw.last_said || raw.last_asked || '',
    reason: raw.reason || 'question',
    files: Array.isArray(raw.files) ? raw.files.filter((f): f is string => typeof f === 'string') : [],
    last_asked: raw.last_asked ?? null,
    last_said: raw.last_said ?? null,
    last_activity_at: typeof raw.last_activity_at === 'number' ? raw.last_activity_at : 0,
    silence_minutes: typeof raw.silence_minutes === 'number' ? raw.silence_minutes : 0,
    status:
      raw.status === 'done' || raw.status === 'snoozed' || raw.status === 'ignored'
        ? raw.status
        : 'pending',
    resolution_note: raw.resolution_note ?? null,
    created_at: raw.created_at ?? null,
    updated_at: raw.updated_at ?? null
  }
}

export async function readTicketsFile(ticketsPath: string): Promise<TicketsFile> {
  try {
    const raw = await readFile(ticketsPath, 'utf8')
    const parsed = JSON.parse(raw) as Partial<TicketsFile>
    const rawTickets = parsed && typeof parsed.tickets === 'object' && parsed.tickets ? parsed.tickets : {}
    const tickets: Record<string, InboxTicket> = {}
    for (const [key, value] of Object.entries(rawTickets)) {
      if (value && typeof value === 'object') {
        tickets[key] = normalizeTicket(key, value as Partial<InboxTicket>)
      }
    }
    return {
      version: typeof parsed?.version === 'number' ? parsed.version : 1,
      updated_at: typeof parsed?.updated_at === 'string' ? parsed.updated_at : null,
      tickets
    }
  } catch {
    return { version: 1, updated_at: null, tickets: {} }
  }
}

export async function writeTicketsFile(ticketsPath: string, data: TicketsFile): Promise<TicketsFile> {
  const dir = path.dirname(ticketsPath)
  await mkdir(dir, { recursive: true })
  const next: TicketsFile = {
    version: data.version || 1,
    updated_at: new Date().toISOString(),
    tickets: data.tickets
  }
  const tmpPath = `${ticketsPath}.tmp.${process.pid}`
  await writeFile(tmpPath, JSON.stringify(next, null, 2), 'utf8')
  await rename(tmpPath, ticketsPath)
  return next
}

export async function readSettingsFile(settingsPath: string): Promise<InboxSettings> {
  try {
    const raw = await readFile(settingsPath, 'utf8')
    const parsed = JSON.parse(raw) as Partial<InboxSettings>
    return normalizeSettings(parsed)
  } catch {
    return defaultSettings()
  }
}

export async function writeSettingsFile(
  settingsPath: string,
  settings: Partial<InboxSettings>
): Promise<InboxSettings> {
  const dir = path.dirname(settingsPath)
  await mkdir(dir, { recursive: true })
  const normalized = normalizeSettings(settings)
  const tmpPath = `${settingsPath}.tmp.${process.pid}`
  await writeFile(tmpPath, JSON.stringify(normalized, null, 2), 'utf8')
  await rename(tmpPath, settingsPath)
  return normalized
}

export function sortTicketsDesc(ticketsMap: Record<string, InboxTicket>): InboxTicket[] {
  return Object.values(ticketsMap).sort((a, b) => (b.last_activity_at || 0) - (a.last_activity_at || 0))
}

async function fetchBots(deps: WorkerDeps, orca: OrcaWorkerApi): Promise<BotInfo[]> {
  try {
    const { stdout } = await deps.execOrca(['bot', 'list', '--json'])
    const parsed = parseBotListOutput(stdout)
    if (parsed.length > 0) return parsed
  } catch (err) {
    orca.log(`orca bot list --json failed: ${err instanceof Error ? err.message : String(err)}`)
  }
  try {
    const { stdout } = await deps.execOrca(['bot', 'list'])
    return parseBotListOutput(stdout)
  } catch (err) {
    orca.log(`orca bot list failed: ${err instanceof Error ? err.message : String(err)}`)
    return []
  }
}

async function pathExists(targetPath: string): Promise<boolean> {
  try {
    await stat(targetPath)
    return true
  } catch {
    return false
  }
}

function buildHandoffBody(ticket: InboxTicket, replyText: string): string {
  const lines = [
    `【转派工单】${ticket.title}`,
    `来源：${ticket.source}${ticket.bot ? ` (${ticket.bot})` : ''}${ticket.workspace_path ? ` | 工作区: ${ticket.workspace_path}` : ''}`,
    ticket.summary ? `原摘要：${ticket.summary}` : '',
    ticket.files.length > 0 ? `相关文件：\n${ticket.files.map((f) => `- ${f}`).join('\n')}` : '',
    '',
    '【主人新指令】',
    replyText
  ]
  return lines.filter((line, idx) => line !== '' || idx === 4).join('\n').trim()
}

export function activateWithDeps(orca: OrcaWorkerApi, deps: WorkerDeps): void {
  orca.panels.handle('inbox.listTickets', async () => {
    const [data, bots] = await Promise.all([readTicketsFile(deps.ticketsPath), fetchBots(deps, orca)])
    return {
      tickets: sortTicketsDesc(data.tickets),
      bots,
      updatedAt: data.updated_at
    }
  })

  orca.panels.handle('inbox.openFile', async ({ path: rawPath }): Promise<OpenFileResult> => {
    const resolved = expandHomePath(rawPath.trim())
    if (!resolved) {
      return { ok: false, message: '文件路径为空' }
    }
    if (await pathExists(resolved)) {
      await deps.openPath(resolved)
      return { ok: true, openedPath: resolved }
    }
    const parentDir = path.dirname(resolved)
    if (parentDir && parentDir !== resolved && (await pathExists(parentDir))) {
      await deps.openPath(parentDir)
      return {
        ok: true,
        openedPath: parentDir,
        fallback: 'parent_dir',
        message: `原文件不存在（可能路径被截断），已打开所在目录：${parentDir}`
      }
    }
    return { ok: false, message: `文件及所在目录均不存在：${resolved}` }
  })

  orca.panels.handle('inbox.sendReply', async ({ key, targetBot, replyText }): Promise<SendReplyResult> => {
    const trimmed = replyText.trim()
    if (!trimmed) {
      return { ok: false, mode: 'handoff', message: '请输入回复内容' }
    }

    const data = await readTicketsFile(deps.ticketsPath)
    const ticket = data.tickets[key]
    if (!ticket) {
      return { ok: false, mode: 'handoff', message: `未找到工单：${key}` }
    }

    const now = new Date().toISOString()
    let mode: SendReplyResult['mode']
    let message: string

    if (targetBot === '__original__') {
      if (ticket.source === 'bot_chat' && ticket.bot) {
        const args = ['orchestration', 'send', '--to', `bot:${ticket.bot}`]
        if (ticket.chat_id) {
          args.push('--chat', ticket.chat_id)
        }
        args.push('--type', 'handoff', '--subject', `主人回复工单: ${ticket.title}`, '--body', trimmed)
        await deps.execOrca(args)
        mode = 'bot_chat'
        message = `已原路发回 ${ticket.bot}`
        ticket.resolution_note = `已原路回复 ${ticket.bot}: ${trimmed.slice(0, 80)}`
      } else {
        await deps.copyToClipboard(trimmed)
        const targetHint = ticket.workspace_path || ticket.session_id || ticket.source
        mode = 'clipboard'
        message = `已复制回复到剪贴板，请前往原会话粘贴：${targetHint}`
        ticket.resolution_note = `已复制回复到剪贴板（原路径: ${targetHint}）`
      }
    } else {
      const body = buildHandoffBody(ticket, trimmed)
      const args = ['orchestration', 'send', '--to', `bot:${targetBot}`]
      if (targetBot === ticket.bot && ticket.chat_id) {
        args.push('--chat', ticket.chat_id)
      }
      args.push('--type', 'handoff', '--subject', `转派工单: ${ticket.title}`, '--body', body)
      await deps.execOrca(args)
      mode = 'handoff'
      message = `已转派给 ${targetBot}`
      ticket.resolution_note = `已转派给 ${targetBot}: ${trimmed.slice(0, 80)}`
    }

    ticket.status = 'done'
    ticket.updated_at = now
    data.tickets[key] = ticket
    const saved = await writeTicketsFile(deps.ticketsPath, data)
    orca.panels.post('inbox.changed', { updatedAt: saved.updated_at })
    return { ok: true, mode, message, ticket }
  })

  orca.panels.handle(
    'inbox.updateStatus',
    async ({ key, status, resolutionNote }): Promise<UpdateStatusResult> => {
      const data = await readTicketsFile(deps.ticketsPath)
      const ticket = data.tickets[key]
      if (!ticket) {
        return { ok: false, message: `未找到工单：${key}` }
      }
      ticket.status = status
      ticket.updated_at = new Date().toISOString()
      if (resolutionNote !== undefined) {
        ticket.resolution_note = resolutionNote
      }
      data.tickets[key] = ticket
      const saved = await writeTicketsFile(deps.ticketsPath, data)
      orca.panels.post('inbox.changed', { updatedAt: saved.updated_at })
      return { ok: true, ticket }
    }
  )

  orca.panels.handle('inbox.getSettings', async (): Promise<InboxSettings> => {
    return readSettingsFile(deps.settingsPath)
  })

  orca.panels.handle('inbox.saveSettings', async (input): Promise<SaveSettingsResult> => {
    const saved = await writeSettingsFile(deps.settingsPath, input)
    return { ok: true, settings: saved, message: '设置已保存' }
  })

  orca.panels.handle('inbox.testMcp', async (config): Promise<TestMcpResult> => {
    const normalized = normalizeSettings({ mcp: config }).mcp
    return deps.testMcp(normalized)
  })

  orca.panels.handle('inbox.runScan', async (): Promise<RunScanResult> => {
    const settings = await readSettingsFile(deps.settingsPath)
    const data = await readTicketsFile(deps.ticketsPath)
    const currentTotal = Object.keys(data.tickets).length

    const rawCandidates: Partial<InboxTicket>[] = []
    const warnings: string[] = []

    if (settings.sourceMode === 'orca_native' || settings.sourceMode === 'both') {
      try {
        const nativeRes = await deps.scanOrcaNative(settings)
        if (!nativeRes.ok) {
          const msg = nativeRes.message || 'Orca 原生扫描未就绪'
          if (settings.sourceMode === 'orca_native') {
            return {
              ok: false,
              added: 0,
              total: currentTotal,
              message: msg
            }
          }
          warnings.push(msg)
        } else {
          rawCandidates.push(...nativeRes.candidates)
        }
      } catch (err) {
        const msg = `Orca 原生扫描失败：${err instanceof Error ? err.message : String(err)}`
        if (settings.sourceMode === 'orca_native') {
          return { ok: false, added: 0, total: currentTotal, message: msg }
        }
        warnings.push(msg)
      }
    }

    if (settings.sourceMode === 'mcp' || settings.sourceMode === 'both') {
      let hasValidTarget = true
      try {
        resolveMcpTarget(settings.mcp)
      } catch {
        hasValidTarget = false
      }

      if (!hasValidTarget) {
        const missingMsg =
          settings.mcp.transport === 'http'
            ? '请先在设置中配置 MCP 服务地址 (URL)'
            : '请先在设置中配置 MCP 启动命令'
        if (settings.sourceMode === 'mcp') {
          return {
            ok: false,
            added: 0,
            total: currentTotal,
            message: missingMsg
          }
        }
        warnings.push('MCP 未配置有效地址或命令，已仅使用 Orca 原生扫描')
      } else {
        try {
          const mcpItems = await deps.scanMcp(settings)
          rawCandidates.push(...mcpItems)
        } catch (err) {
          const msg = `MCP 扫描失败：${err instanceof Error ? err.message : String(err)}`
          if (settings.sourceMode === 'mcp') {
            return { ok: false, added: 0, total: currentTotal, message: msg }
          }
          warnings.push(msg)
        }
      }
    }

    // Deduplicate candidates by key keeping highest last_activity_at
    const deduped = new Map<string, Partial<InboxTicket>>()
    for (const item of rawCandidates) {
      if (!item || typeof item.key !== 'string' || !item.key) continue
      const prev = deduped.get(item.key)
      if (!prev || (item.last_activity_at || 0) >= (prev.last_activity_at || 0)) {
        deduped.set(item.key, item)
      }
    }

    const now = new Date().toISOString()
    let added = 0
    let changed = false

    for (const item of deduped.values()) {
      const key = item.key!
      const existing = data.tickets[key]
      if (!existing) {
        const normalized = normalizeTicket(key, {
          ...item,
          summary: item.summary || item.last_said || item.last_asked || '待处理会话',
          status: 'pending',
          created_at: now,
          updated_at: now
        })
        data.tickets[key] = normalized
        added += 1
        changed = true
      } else if (existing.status === 'pending') {
        const mergedFiles = Array.from(
          new Set([...existing.files, ...(Array.isArray(item.files) ? item.files : [])])
        )
        const nextActivity =
          typeof item.last_activity_at === 'number'
            ? Math.max(existing.last_activity_at, item.last_activity_at)
            : existing.last_activity_at
        const nextSilence =
          typeof item.silence_minutes === 'number' ? item.silence_minutes : existing.silence_minutes
        if (
          mergedFiles.length !== existing.files.length ||
          nextActivity !== existing.last_activity_at ||
          nextSilence !== existing.silence_minutes
        ) {
          existing.files = mergedFiles
          existing.last_activity_at = nextActivity
          existing.silence_minutes = nextSilence
          existing.updated_at = now
          changed = true
        }
      }
    }

    let updatedAt = data.updated_at
    if (changed) {
      const saved = await writeTicketsFile(deps.ticketsPath, data)
      updatedAt = saved.updated_at
      orca.panels.post('inbox.changed', { updatedAt })
    }

    const total = Object.keys(data.tickets).length
    const baseMsg = added > 0 ? `巡检完成：新增 ${added} 条工单` : '巡检完成：暂无新工单'
    return {
      ok: warnings.length === 0,
      added,
      total,
      message: warnings.length > 0 ? `${baseMsg}（${warnings.join('；')}）` : baseMsg
    }
  })
}

export default function activate(orca: OrcaWorkerApi): void {
  activateWithDeps(orca, defaultDeps())
}
