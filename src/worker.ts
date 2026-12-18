// Worker for orca-agent-inbox: manages ~/.orca/inbox/tickets.json, ~/.orca/inbox/settings.json,
// `orca bot list`, file opening, reply/handoff dispatch, status updates, and delegates
// the patrol scan to ~/.orca/inbox/patrol.py (the single shared patrol pipeline).
import { execFile, spawn } from 'node:child_process'
import { mkdir, readFile, rename, stat, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import type { OrcaWorkerApi } from 'orca/worker'
import type {
  AgentOption,
  BotInfo,
  DeleteTicketResult,
  InboxSettings,
  InboxTicket,
  ListAgentsResult,
  OpenFileResult,
  RunScanResult,
  SaveSettingsResult,
  SendReplyResult,
  TicketsFile,
  UpdateStatusResult
} from './protocol'

const execFileAsync = promisify(execFile)

export interface WorkerDeps {
  ticketsPath: string
  settingsPath: string
  /** 默认 = 本插件仓库里的 scripts/patrol.py（相对 worker 模块定位） */
  patrolScriptPath?: string
  execOrca: (args: string[]) => Promise<{ stdout: string; stderr: string }>
  execPatrol: (scriptPath: string, args: string[], timeoutMs: number) => Promise<{ stdout: string; stderr: string }>
  openPath: (targetPath: string) => Promise<void>
  copyToClipboard: (text: string) => Promise<void>
}

export function defaultPatrolScriptPath(): string {
  return process.env.ORCA_INBOX_PATROL_SCRIPT || fileURLToPath(new URL('../scripts/patrol.py', import.meta.url))
}

export function defaultTicketsPath(): string {
  return process.env.ORCA_INBOX_TICKETS_PATH || path.join(os.homedir(), '.orca', 'inbox', 'tickets.json')
}

export function defaultSettingsPath(): string {
  return process.env.ORCA_INBOX_SETTINGS_PATH || path.join(os.homedir(), '.orca', 'inbox', 'settings.json')
}

export function defaultSettings(): InboxSettings {
  return {
    silenceMinutes: 20,
    activeWindowHours: 48,
    excludeTitleKeywords: ['巡检', 'patrol', 'heartbeat'],
    patrolAgent: '',
    sampleLimit: 50,
    patrolTimeoutSeconds: 180,
    magpieBin: ''
  }
}

export function normalizeSettings(raw?: Partial<InboxSettings> | null): InboxSettings {
  const base = defaultSettings()
  if (!raw || typeof raw !== 'object') return base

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

  const sampleLimit =
    typeof raw.sampleLimit === 'number' && Number.isFinite(raw.sampleLimit) && raw.sampleLimit >= 1
      ? Math.floor(raw.sampleLimit)
      : base.sampleLimit

  const patrolTimeoutSeconds =
    typeof raw.patrolTimeoutSeconds === 'number' &&
    Number.isFinite(raw.patrolTimeoutSeconds) &&
    raw.patrolTimeoutSeconds >= 10
      ? Math.floor(raw.patrolTimeoutSeconds)
      : base.patrolTimeoutSeconds

  return {
    silenceMinutes,
    activeWindowHours,
    excludeTitleKeywords,
    patrolAgent: typeof raw.patrolAgent === 'string' ? raw.patrolAgent.trim() : base.patrolAgent,
    sampleLimit,
    patrolTimeoutSeconds,
    magpieBin: typeof raw.magpieBin === 'string' ? raw.magpieBin.trim() : base.magpieBin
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
    execPatrol: async (scriptPath, args, timeoutMs) => {
      const { stdout, stderr } = await execFileAsync('python3', [scriptPath, ...args], {
        timeout: timeoutMs,
        maxBuffer: 8 * 1024 * 1024,
        cwd: os.homedir()
      })
      return { stdout, stderr }
    },
    openPath: async (targetPath) => {
      if (process.platform === 'darwin') {
        await execFileAsync('open', [targetPath], { timeout: 10000 })
      } else if (process.platform === 'win32') {
        await execFileAsync('cmd', ['/c', 'start', '', targetPath], { timeout: 10000 })
      } else {
        await execFileAsync('xdg-open', [targetPath], { timeout: 10000 })
      }
    },
    copyToClipboard: copyToClipboardCrossPlatform
  }
}

export function expandHomePath(inputPath: string): string {
  if (inputPath === '~') return os.homedir()
  if (inputPath.startsWith('~/')) return path.join(os.homedir(), inputPath.slice(2))
  return inputPath
}

function normalizeTicket(key: string, raw: Partial<InboxTicket>): InboxTicket {
  const knownSource =
    raw.source === 'worktree' ||
    raw.source === 'external' ||
    raw.source === 'orca' ||
    raw.source === 'magpie'
      ? raw.source
      : 'bot_chat'
  return {
    key: raw.key || key,
    source: knownSource,
    agent: raw.agent ?? null,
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

export function parseBotListOutput(stdout: string): BotInfo[] {
  const trimmed = stdout.trim()
  if (!trimmed) return []

  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try {
      const parsed = JSON.parse(trimmed) as {
        ok?: boolean
        result?: { bots?: Array<{ name?: string; agent?: string; paused?: boolean; specialty?: string }> }
        bots?: Array<{ name?: string; agent?: string; paused?: boolean; specialty?: string }>
      }
      const list = parsed?.result?.bots ?? parsed?.bots
      if (Array.isArray(list)) {
        const seen = new Set<string>()
        const bots: BotInfo[] = []
        for (const item of list) {
          if (item && typeof item.name === 'string' && item.name.trim() && !seen.has(item.name)) {
            seen.add(item.name.trim())
            bots.push({
              name: item.name.trim(),
              agent: typeof item.agent === 'string' ? item.agent : undefined,
              paused: typeof item.paused === 'boolean' ? item.paused : undefined,
              specialty: typeof item.specialty === 'string' ? item.specialty : undefined
            })
          }
        }
        return bots
      }
    } catch {
      // Fall through to line-based parsing.
    }
  }

  const seen = new Set<string>()
  const bots: BotInfo[] = []
  for (const line of trimmed.split(/\r?\n/)) {
    const match = line.trim().match(/^"?bot:([^"(]+?)"?\s+\(([^)]+)\)/)
    if (match) {
      const name = match[1].trim()
      const agent = match[2].trim()
      if (name && !seen.has(name)) {
        seen.add(name)
        bots.push({ name, agent })
      }
    }
  }
  return bots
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

async function runPatrolJson(
  deps: WorkerDeps,
  args: string[],
  timeoutMs: number
): Promise<Record<string, unknown>> {
  const scriptPath = deps.patrolScriptPath || defaultPatrolScriptPath()
  try {
    const { stdout } = await deps.execPatrol(scriptPath, args, timeoutMs)
    const text = (stdout || '').trim()
    if (!text) return { ok: false, message: '巡检脚本没有输出' }
    try {
      const parsed = JSON.parse(text) as unknown
      return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : { ok: false, message: '巡检脚本输出格式不正确' }
    } catch {
      return { ok: false, message: `巡检脚本输出无法解析：${text.slice(0, 200)}` }
    }
  } catch (err) {
    const failure = err as { stdout?: string; stderr?: string; message?: string }
    try {
      if (failure.stdout && failure.stdout.trim()) {
        const parsed = JSON.parse(failure.stdout) as unknown
        if (parsed && typeof parsed === 'object') return parsed as Record<string, unknown>
      }
    } catch {
      // fall through
    }
    return { ok: false, message: failure.stderr?.trim() || failure.message || String(err) }
  }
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

  orca.panels.handle('inbox.deleteTicket', async ({ key }): Promise<DeleteTicketResult> => {
    const data = await readTicketsFile(deps.ticketsPath)
    if (!data.tickets[key]) {
      return { ok: false, message: `未找到工单：${key}` }
    }
    delete data.tickets[key]
    const saved = await writeTicketsFile(deps.ticketsPath, data)
    orca.panels.post('inbox.changed', { updatedAt: saved.updated_at })
    return { ok: true, message: '工单已删除' }
  })

  orca.panels.handle('inbox.getSettings', async (): Promise<InboxSettings> => {
    return readSettingsFile(deps.settingsPath)
  })

  orca.panels.handle('inbox.saveSettings', async (input): Promise<SaveSettingsResult> => {
    const saved = await writeSettingsFile(deps.settingsPath, input)
    return { ok: true, settings: saved, message: '设置已保存' }
  })

  orca.panels.handle('inbox.listAgents', async (): Promise<ListAgentsResult> => {
    const result = await runPatrolJson(deps, ['agents'], 20000)
    const rawAgents = Array.isArray(result.agents) ? result.agents : []
    const agents: AgentOption[] = rawAgents
      .filter((a): a is Record<string, unknown> => Boolean(a) && typeof a === 'object')
      .map((a) => ({
        id: String(a.id || ''),
        name: String(a.name || a.id || ''),
        default: Boolean(a.default),
        supported: Boolean(a.supported)
      }))
      .filter((a) => a.id)
    const response: ListAgentsResult = {
      ok: result.ok !== false && agents.length > 0,
      agents
    }
    if (typeof result.message === 'string' && result.message) {
      response.message = result.message
    }
    return response
  })

  orca.panels.handle('inbox.runScan', async (): Promise<RunScanResult> => {
    const settings = await readSettingsFile(deps.settingsPath)
    const timeoutMs = Math.max(30, settings.patrolTimeoutSeconds + 60) * 1000
    const result = await runPatrolJson(deps, ['run', '--trigger', 'manual', '--json'], timeoutMs)
    const ok = result.ok === true
    const response: RunScanResult = {
      ok,
      added: typeof result.added === 'number' ? result.added : 0,
      updated: typeof result.updated === 'number' ? result.updated : 0,
      candidates: typeof result.candidates === 'number' ? result.candidates : 0,
      message:
        typeof result.message === 'string' && result.message.trim()
          ? result.message
          : ok
            ? '巡检完成'
            : '巡检失败'
    }
    if (typeof result.total === 'number') {
      response.total = result.total
    }
    return response
  })
}

export default function activate(orca: OrcaWorkerApi): void {
  activateWithDeps(orca, defaultDeps())
}
