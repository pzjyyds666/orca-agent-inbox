// Built-in Orca native scanner: scans `orca bot list`, `orca bot chats`, and `orca worktree ps`
// without any external scripts or hardcoded machine-specific paths.
import os from 'node:os'
import type { BotInfo, InboxSettings, InboxTicket, TicketReason } from './protocol'

export type ExecOrcaFn = (args: string[]) => Promise<{ stdout: string; stderr: string }>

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
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw <= 0) return 0
  // Convert seconds to milliseconds if needed
  return raw < 1e12 ? raw * 1000 : raw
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

interface RawBotChat {
  id?: string
  title?: string | null
  lastActivityAt?: number
  lastAsked?: string | null
  lastSaid?: string | null
  closed?: boolean
}

interface RawWorktreeAgent {
  paneKey?: string
  orcaSessionId?: string
  state?: string
  taskTitle?: string | null
  displayName?: string | null
  conversationName?: string | null
  prompt?: string | null
  lastAssistantMessage?: string | null
  stateStartedAt?: number
  updatedAt?: number
}

interface RawWorktree {
  worktreeId?: string
  repo?: string
  path?: string
  bot?: string | null
  botHome?: boolean
  displayName?: string
  lastActivityAt?: number
  agents?: RawWorktreeAgent[]
}

export async function scanOrcaNative(
  execOrca: ExecOrcaFn,
  settings: InboxSettings,
  nowMs: number = Date.now(),
  homeDir: string = os.homedir()
): Promise<Partial<InboxTicket>[]> {
  const candidatesByKey = new Map<string, Partial<InboxTicket>>()
  const windowMs = Math.max(1, settings.activeWindowHours) * 3600 * 1000
  const minSilence = Math.max(0, settings.silenceMinutes)

  const upsertCandidate = (candidate: Partial<InboxTicket>) => {
    if (!candidate.key) return
    const prev = candidatesByKey.get(candidate.key)
    if (!prev || (candidate.last_activity_at || 0) >= (prev.last_activity_at || 0)) {
      candidatesByKey.set(candidate.key, candidate)
    }
  }

  // 1. Fetch bots & scan each bot's chats
  let bots: BotInfo[] = []
  try {
    const { stdout } = await execOrca(['bot', 'list', '--json'])
    bots = parseBotListOutput(stdout)
  } catch {
    // fallback to plain text
  }
  if (bots.length === 0) {
    try {
      const { stdout } = await execOrca(['bot', 'list'])
      bots = parseBotListOutput(stdout)
    } catch {
      bots = []
    }
  }

  for (const bot of bots) {
    try {
      const { stdout } = await execOrca(['bot', 'chats', '--bot', bot.name, '--json'])
      const parsed = JSON.parse(stdout) as {
        result?: { chats?: RawBotChat[] }
        chats?: RawBotChat[]
      }
      const chats = parsed?.result?.chats ?? parsed?.chats ?? []
      if (!Array.isArray(chats)) continue

      for (const chat of chats) {
        if (!chat || !chat.id || chat.closed) continue
        const lastActivityAt = normalizeTimestampMs(chat.lastActivityAt)
        if (!lastActivityAt) continue
        const ageMs = nowMs - lastActivityAt
        if (ageMs > windowMs) continue
        const silenceMinutes = Math.max(0, Math.floor(ageMs / 60000))
        if (silenceMinutes < minSilence) continue

        const title = (chat.title && chat.title.trim()) || `${bot.name} 会话`
        if (isExcludedTitle(title, settings.excludeTitleKeywords)) continue

        const combinedText = [chat.lastSaid, chat.lastAsked].filter(Boolean).join('\n')
        const files = extractFilePaths(combinedText, homeDir)
        const signals = detectSignals(combinedText)
        if (files.length === 0 && !signals.hasQuestion && !signals.hasDelivery) continue

        const summarySource = chat.lastSaid || chat.lastAsked || title
        upsertCandidate({
          key: `bot_chat:${bot.name}:${chat.id}`,
          source: 'bot_chat',
          bot: bot.name,
          chat_id: chat.id,
          title,
          summary: summarySource.slice(0, 240),
          reason: resolveReason(files.length, signals.hasQuestion),
          files,
          last_asked: chat.lastAsked ?? null,
          last_said: chat.lastSaid ?? null,
          last_activity_at: lastActivityAt,
          silence_minutes: silenceMinutes
        })
      }
    } catch {
      // Skip failing bot so other bots/worktrees still scan cleanly.
    }
  }

  // 2. Scan non-Bot worktree idle/waiting/blocked sessions
  try {
    const { stdout } = await execOrca([
      'worktree',
      'ps',
      '--since',
      `${Math.max(1, settings.activeWindowHours)}h`,
      '--json'
    ])
    const parsed = JSON.parse(stdout) as {
      result?: { worktrees?: RawWorktree[] }
      worktrees?: RawWorktree[]
    }
    const worktrees = parsed?.result?.worktrees ?? parsed?.worktrees ?? []
    if (Array.isArray(worktrees)) {
      for (const wt of worktrees) {
        if (!wt || wt.bot || wt.botHome) continue
        const agents = Array.isArray(wt.agents) ? wt.agents : []
        for (const agent of agents) {
          if (!agent) continue
          const state = (agent.state || '').toLowerCase()
          if (state !== 'idle' && state !== 'waiting' && state !== 'blocked') continue

          const lastActivityAt =
            normalizeTimestampMs(agent.updatedAt) ||
            normalizeTimestampMs(agent.stateStartedAt) ||
            normalizeTimestampMs(wt.lastActivityAt)
          if (!lastActivityAt) continue

          const ageMs = nowMs - lastActivityAt
          if (ageMs > windowMs) continue
          const silenceMinutes = Math.max(0, Math.floor(ageMs / 60000))
          if (silenceMinutes < minSilence) continue

          const title =
            agent.taskTitle ||
            agent.displayName ||
            agent.conversationName ||
            wt.displayName ||
            wt.repo ||
            '工作区会话'
          if (isExcludedTitle(title, settings.excludeTitleKeywords)) continue

          const combinedText = [agent.lastAssistantMessage, agent.prompt].filter(Boolean).join('\n')
          const files = extractFilePaths(combinedText, homeDir)
          const signals = detectSignals(combinedText)
          if (files.length === 0 && !signals.hasQuestion && !signals.hasDelivery) continue

          const sessionId = agent.orcaSessionId || agent.paneKey || 'default'
          const wtKey = wt.worktreeId || wt.path || wt.repo || 'workspace'
          const summarySource = agent.lastAssistantMessage || agent.prompt || title

          upsertCandidate({
            key: `worktree:${wtKey}:${sessionId}`,
            source: 'worktree',
            bot: null,
            session_id: sessionId,
            workspace_path: wt.path ?? null,
            title,
            summary: summarySource.slice(0, 240),
            reason: resolveReason(files.length, signals.hasQuestion),
            files,
            last_asked: agent.prompt ?? null,
            last_said: agent.lastAssistantMessage ?? null,
            last_activity_at: lastActivityAt,
            silence_minutes: silenceMinutes
          })
        }
      }
    }
  } catch {
    // Worktree scan failure should not crash the scan.
  }

  return Array.from(candidatesByKey.values())
}
