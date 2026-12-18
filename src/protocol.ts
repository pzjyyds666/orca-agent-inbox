// The panel <-> worker contract, declared once: src/panel.tsx and src/worker.ts both read it.
export type TicketSource = 'bot_chat' | 'worktree' | 'external'
export type TicketReason = 'file' | 'question' | 'file_and_question'
export type TicketStatus = 'pending' | 'done' | 'snoozed' | 'ignored'
export type DataSourceMode = 'orca_native' | 'mcp' | 'both'
export type McpTransport = 'stdio' | 'http'

export interface McpSourceConfig {
  enabled: boolean
  transport: McpTransport
  commandLine: string
  url: string
  headers?: string
  limit: number
}

export interface InboxSettings {
  sourceMode: DataSourceMode
  silenceMinutes: number
  activeWindowHours: number
  excludeTitleKeywords: string[]
  mcp: McpSourceConfig
}

export interface SaveSettingsResult {
  ok: boolean
  settings: InboxSettings
  message?: string
}

export interface TestMcpResult {
  ok: boolean
  tools: string[]
  selectedTool?: string | null
  message: string
}

export interface InboxTicket {
  key: string
  source: TicketSource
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

export interface RunScanResult {
  ok: boolean
  added: number
  total: number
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
    /** Runs configured data source scan (Orca native and/or MCP) and upserts new candidates into tickets.json. */
    'inbox.runScan': { output: RunScanResult }
    /** Reads inbox settings from ~/.orca/inbox/settings.json. */
    'inbox.getSettings': { output: InboxSettings }
    /** Persists inbox settings to ~/.orca/inbox/settings.json. */
    'inbox.saveSettings': { input: InboxSettings; output: SaveSettingsResult }
    /** Tests an MCP server (stdio or http) with initialize + tools/list. */
    'inbox.testMcp': { input: McpSourceConfig; output: TestMcpResult }
  }
  interface PluginPanelEvents {
    /** Posted to every open panel after tickets.json changes. */
    'inbox.changed': { updatedAt: string | null }
  }
}
