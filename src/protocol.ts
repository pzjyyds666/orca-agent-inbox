// The panel <-> worker contract, declared once: src/panel.tsx and src/worker.ts both read it.
export type TicketSource = 'bot_chat' | 'worktree' | 'external' | 'orca' | 'magpie'
export type TicketReason = 'file' | 'question' | 'file_and_question'
export type TicketStatus = 'pending' | 'done' | 'snoozed' | 'ignored'

export interface InboxSettings {
  silenceMinutes: number
  activeWindowHours: number
  excludeTitleKeywords: string[]
  patrolAgent: string
  sampleLimit: number
  patrolTimeoutSeconds: number
  magpieBin: string
}

export interface SaveSettingsResult {
  ok: boolean
  settings: InboxSettings
  message?: string
}

export interface AgentOption {
  id: string
  name: string
  default: boolean
  supported: boolean
}

export interface ListAgentsResult {
  ok: boolean
  agents: AgentOption[]
  message?: string
}

export interface InboxTicket {
  key: string
  source: TicketSource
  agent?: string | null
  bot: string | null
  chat_id?: string | null
  session_id?: string | null
  workspace_path?: string | null
  title: string
  summary: string
  reason: TicketReason | string
  files: string[]
  last_asked?: string | null
  last_said?: string | null
  last_activity_at: number
  silence_minutes: number
  status: TicketStatus
  resolution_note?: string | null
  created_at?: string | null
  updated_at?: string | null
}

export interface TicketsFile {
  version: number
  updated_at: string | null
  tickets: Record<string, InboxTicket>
}

export interface BotInfo {
  name: string
  agent?: string
  paused?: boolean
  specialty?: string
}

export interface ListTicketsResult {
  tickets: InboxTicket[]
  bots: BotInfo[]
  updatedAt: string | null
}

export interface OpenFileInput {
  path: string
  workspacePath?: string | null
}

export interface OpenFileResult {
  ok: boolean
  openedPath?: string
  fallback?: 'parent_dir'
  message?: string
}

export interface SendReplyInput {
  key: string
  targetBot: string
  replyText: string
}

export interface SendReplyResult {
  ok: boolean
  mode: 'bot_chat' | 'handoff' | 'clipboard'
  message: string
  ticket?: InboxTicket
}

export interface UpdateStatusInput {
  key: string
  status: TicketStatus
  resolutionNote?: string
}

export interface UpdateStatusResult {
  ok: boolean
  ticket?: InboxTicket
  message?: string
}

export interface DeleteTicketInput {
  key: string
}

export interface DeleteTicketResult {
  ok: boolean
  message?: string
}

export interface RunScanResult {
  ok: boolean
  added?: number
  updated?: number
  candidates?: number
  total?: number
  message: string
}

declare module 'orca' {
  interface PluginRequests {
    /** Reads ~/.orca/inbox/tickets.json and queries `orca bot list`. */
    'inbox.listTickets': { output: ListTicketsResult }
    /** Opens a file (or falls back to its parent directory if truncated/missing). */
    'inbox.openFile': { input: OpenFileInput; output: OpenFileResult }
    /** Sends reply back to original bot/clipboard or hands off to another bot, then archives. */
    'inbox.sendReply': { input: SendReplyInput; output: SendReplyResult }
    /** Updates a ticket status (done, snoozed, pending, ignored). */
    'inbox.updateStatus': { input: UpdateStatusInput; output: UpdateStatusResult }
    /** Deletes a ticket from tickets.json. */
    'inbox.deleteTicket': { input: DeleteTicketInput; output: DeleteTicketResult }
    /** Runs the patrol script (manual trigger) which samples sessions, asks the selected agent, and upserts tickets. */
    'inbox.runScan': { output: RunScanResult }
    /** Reads inbox settings from ~/.orca/inbox/settings.json. */
    'inbox.getSettings': { output: InboxSettings }
    /** Persists inbox settings to ~/.orca/inbox/settings.json. */
    'inbox.saveSettings': { input: InboxSettings; output: SaveSettingsResult }
    /** Lists installed Orca agents that can run the patrol judgement. */
    'inbox.listAgents': { output: ListAgentsResult }
  }
  interface PluginPanelEvents {
    /** Posted to every open panel after tickets.json changes. */
    'inbox.changed': { updatedAt: string | null }
  }
}
