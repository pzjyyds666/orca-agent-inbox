// Built-in Orca native scanner: uses `orca search --index-status --json` and `orca search --json`
// without any external scripts or hardcoded machine-specific paths.
import os from 'node:os'
import type { BotInfo, InboxSettings, InboxTicket, TicketReason } from './protocol'

export type ExecOrcaFn = (args: string[]) => Promise<{ stdout: string; stderr: string }>

export interface NativeScanResult {
  ok: boolean
  candidates: Partial<InboxTicket>[]
  message?: string
}

export const SEARCH_DISABLED_MESSAGE =
  'Orca 智能体会话搜索未开启，请在 Orca 设置 → 智能体会话搜索中开启「本地 Mac」，或切换为自定义 MCP 模式'

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function cleanTrailingPunctuation(rawPath: string): string {
  return rawPath.replace(/[,.;:!?'"`)\]]+$/, '')
}

export function extractFilePaths(text: string, homeDir: string = os.homedir()): string[] {
  if (!text) return []
  const results = new Set<string>()

  const addMatch = (raw: string) => {
    let cleaned = cleanTrailingPunctuation(raw.trim())
    if (cleaned.startsWith('file://')) {
      cleaned = cleaned.slice('file://'.length)
    }
    if (cleaned.length > 1) {
      results.add(cleaned)
    }
  }

  // 1. file:///... URLs
  const fileUrlRe = /file:\/\/\/[^\s"'`<>()[\]{}，。；：！？]+/g
  for (const match of text.matchAll(fileUrlRe)) {
    addMatch(match[0])
  }

  // 2. ~/... paths
  const tildeRe = /(?:^|[\s"'`(（【\[])(~\/[^\s"'`<>()[\]{}，。；：！？]+)/g
  for (const match of text.matchAll(tildeRe)) {
    if (match[1]) addMatch(match[1])
  }

  // 3. ${homeDir}/... paths (dynamic based on os.homedir())
  const normalizedHome = homeDir.replace(/\\/g, '/')
  if (normalizedHome) {
    const homeRe = new RegExp(
      `(?:^|[\\s"'\`(（【\\[])(${escapeRegExp(normalizedHome)}\\/[^\\s"'\`<>()[\\]{}，。；：！？]+)`,
      'g'
    )
    for (const match of text.matchAll(homeRe)) {
      if (match[1]) addMatch(match[1])
    }
  }

  // 4. Windows home paths if homeDir uses backslashes
  if (homeDir.includes('\\')) {
    const winHomeRe = new RegExp(
      `(?:^|[\\s"'\`(（【\\[])(${escapeRegExp(homeDir)}\\\\[^\\s"'\`<>()[\\]{}，。；：！？]+)`,
      'g'
    )
    for (const match of text.matchAll(winHomeRe)) {
      if (match[1]) addMatch(match[1])
    }
  }

  return Array.from(results)
}

const QUESTION_SIGNAL_RE =
  /[？?]|请问|是否|确认|麻烦|需要你|请看|审阅|怎么|哪种|还是|please confirm|let me know|which one|should i|would you|can you|waiting for/i

const DELIVERY_SIGNAL_RE =
  /已生成|已完成|已输出|已保存|交付|报告|请查收|请查阅|generated|created|saved to|report|ready for review|deliverable/i

export function detectSignals(text: string): {
  hasQuestion: boolean
  hasDelivery: boolean
} {
  if (!text) return { hasQuestion: false, hasDelivery: false }
  return {
    hasQuestion: QUESTION_SIGNAL_RE.test(text),
    hasDelivery: DELIVERY_SIGNAL_RE.test(text)
  }
}

export function resolveReason(filesCount: number, hasQuestion: boolean): TicketReason {
  if (filesCount > 0 && hasQuestion) return 'file_and_question'
  if (filesCount > 0) return 'file'
  return 'question'
}

export function isExcludedTitle(title: string, keywords: string[]): boolean {
  if (!title || keywords.length === 0) return false
  const lowerTitle = title.toLowerCase()
  return keywords.some((kw) => {
    const trimmed = kw.trim().toLowerCase()
    return trimmed.length > 0 && lowerTitle.includes(trimmed)
  })
}

function normalizeTimestampMs(raw: unknown): number {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
    return raw < 1e12 ? raw * 1000 : raw
  }
  if (typeof raw === 'string' && raw.trim()) {
    const parsed = Date.parse(raw)
    if (Number.isFinite(parsed) && parsed > 0) return parsed
  }
  return 0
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
            seen.add(item.name)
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

interface RawSearchHit {
  sessionId?: string
  session_id?: string
  id?: string
  key?: string
  agent?: string
  agentType?: string
  title?: string | null
  sessionTitle?: string | null
  conversationName?: string | null
  workspacePath?: string | null
  workspace_path?: string | null
  path?: string | null
  cwd?: string | null
  projectPath?: string | null
  updatedAt?: number | string | null
  updated_at?: number | string | null
  lastActivityAt?: number | string | null
  last_activity_at?: number | string | null
  timestamp?: number | string | null
  snippet?: string | null
  summary?: string | null
  preview?: string | null
  text?: string | null
  matchedText?: string | null
  lastAssistantMessage?: string | null
  files?: string[]
}

export async function scanOrcaNative(
  execOrca: ExecOrcaFn,
  settings: InboxSettings,
  nowMs: number = Date.now(),
  homeDir: string = os.homedir()
): Promise<NativeScanResult> {
  // 1. Pre-check `orca search --index-status --json`
  try {
    const { stdout } = await execOrca(['search', '--index-status', '--json'])
    const statusParsed = JSON.parse(stdout) as {
      ok?: boolean
      result?: { enabled?: boolean }
    }
    if (statusParsed?.result?.enabled === false) {
      return {
        ok: false,
        candidates: [],
        message: SEARCH_DISABLED_MESSAGE
      }
    }
  } catch (err) {
    return {
      ok: false,
      candidates: [],
      message: `检查 Orca 会话搜索状态失败：${err instanceof Error ? err.message : String(err)}`
    }
  }

  // 2. Query `orca search --query "*" --since <iso> --sort newest --limit 50 --json`
  const windowHours = Math.max(1, settings.activeWindowHours)
  const windowMs = windowHours * 3600 * 1000
  const minSilence = Math.max(0, settings.silenceMinutes)
  const sinceIso = new Date(nowMs - windowMs).toISOString()

  let searchParsed: {
    ok?: boolean
    result?: {
      kind?: string
      reason?: string
      hits?: RawSearchHit[]
      results?: RawSearchHit[]
      sessions?: RawSearchHit[]
      items?: RawSearchHit[]
    }
    hits?: RawSearchHit[]
  }
  try {
    const { stdout } = await execOrca([
      'search',
      '--query',
      '*',
      '--since',
      sinceIso,
      '--sort',
      'newest',
      '--limit',
      '50',
      '--json'
    ])
    searchParsed = JSON.parse(stdout) as typeof searchParsed
  } catch (err) {
    return {
      ok: false,
      candidates: [],
      message: `Orca 会话搜索失败：${err instanceof Error ? err.message : String(err)}`
    }
  }

  if (searchParsed?.result?.kind === 'unavailable' && searchParsed?.result?.reason === 'disabled') {
    return {
      ok: false,
      candidates: [],
      message: SEARCH_DISABLED_MESSAGE
    }
  }

  const hits =
    searchParsed?.result?.hits ??
    searchParsed?.result?.results ??
    searchParsed?.result?.sessions ??
    searchParsed?.result?.items ??
    searchParsed?.hits ??
    []

  const candidatesByKey = new Map<string, Partial<InboxTicket>>()
  if (Array.isArray(hits)) {
    for (let i = 0; i < hits.length; i++) {
      const hit = hits[i]
      if (!hit || typeof hit !== 'object') continue

      const sessionId = hit.sessionId || hit.session_id || hit.id || `hit_${i}`
      const lastActivityAt =
        normalizeTimestampMs(
          hit.updatedAt ?? hit.updated_at ?? hit.lastActivityAt ?? hit.last_activity_at ?? hit.timestamp
        ) || nowMs

      const ageMs = nowMs - lastActivityAt
      if (ageMs > windowMs) continue
      const silenceMinutes = Math.max(0, Math.floor(ageMs / 60000))
      if (silenceMinutes < minSilence) continue

      const workspacePath =
        hit.workspacePath || hit.workspace_path || hit.path || hit.cwd || hit.projectPath || null
      const agent = hit.agent || hit.agentType || null
      const rawTitle =
        (hit.title && hit.title.trim()) ||
        (hit.sessionTitle && hit.sessionTitle.trim()) ||
        (hit.conversationName && hit.conversationName.trim()) ||
        (workspacePath ? `${workspacePath.split(/[\\/]/).filter(Boolean).pop() || '工作区'} 会话` : null) ||
        (agent ? `${agent} 会话` : 'Orca 会话')

      if (isExcludedTitle(rawTitle, settings.excludeTitleKeywords)) continue

      const snippetText =
        hit.lastAssistantMessage ||
        hit.summary ||
        hit.snippet ||
        hit.preview ||
        hit.matchedText ||
        hit.text ||
        ''

      const explicitFiles = Array.isArray(hit.files)
        ? hit.files.filter((f): f is string => typeof f === 'string' && f.trim().length > 0)
        : []
      const files = Array.from(new Set([...explicitFiles, ...extractFilePaths(snippetText, homeDir)]))
      const signals = detectSignals(snippetText)
      if (files.length === 0 && !signals.hasQuestion && !signals.hasDelivery) continue

      const key = hit.key || `orca_search:${sessionId}`
      const prev = candidatesByKey.get(key)
      if (!prev || lastActivityAt >= (prev.last_activity_at || 0)) {
        candidatesByKey.set(key, {
          key,
          source: workspacePath ? 'worktree' : 'external',
          bot: null,
          session_id: sessionId,
          workspace_path: workspacePath,
          title: rawTitle,
          summary: (snippetText || rawTitle).slice(0, 240),
          reason: resolveReason(files.length, signals.hasQuestion),
          files,
          last_said: snippetText || null,
          last_activity_at: lastActivityAt,
          silence_minutes: silenceMinutes
        })
      }
    }
  }

  return {
    ok: true,
    candidates: Array.from(candidatesByKey.values())
  }
}
