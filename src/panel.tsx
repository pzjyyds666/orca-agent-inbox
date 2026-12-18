// Sidebar panel for orca-agent-inbox ("Agent 收件箱").
// No build step: Orca strips the types and compiles JSX when the panel loads.
import {
  atom,
  Badge,
  Button,
  Callout,
  Card,
  Collapsible,
  EmptyState,
  Field,
  Heading,
  IconButton,
  Input,
  plugin,
  read,
  Row,
  Select,
  set,
  Spinner,
  Stack,
  Tab,
  Tabs,
  Text,
  Textarea,
  update,
  type PanelContext,
  type Tone
} from 'orca'
import type {
  AgentOption,
  BotInfo,
  InboxSettings,
  InboxTicket,
  TicketSource,
  TicketStatus
} from './protocol'

type NoticeState = { tone: Tone; text: string } | null

interface SettingsFormState {
  silenceMinutes: string
  activeWindowHours: string
  excludeKeywords: string
  patrolAgent: string
  sampleLimit: string
  patrolTimeoutSeconds: string
  magpieBin: string
}

// 预览两行 + 省略号：按侧边栏宽度估算的字符预算（每行约 45 个字符 × 2 行）。
const PREVIEW_MAX_CHARS = 50

function defaultFormState(): SettingsFormState {
  return {
    silenceMinutes: '',
    activeWindowHours: '',
    excludeKeywords: '',
    patrolAgent: '',
    sampleLimit: '',
    patrolTimeoutSeconds: '',
    magpieBin: ''
  }
}

function settingsToForm(s: InboxSettings): SettingsFormState {
  return {
    silenceMinutes: String(s.silenceMinutes),
    activeWindowHours: String(s.activeWindowHours),
    excludeKeywords: s.excludeTitleKeywords.join(', '),
    patrolAgent: s.patrolAgent || '',
    sampleLimit: String(s.sampleLimit),
    patrolTimeoutSeconds: String(s.patrolTimeoutSeconds),
    magpieBin: s.magpieBin || ''
  }
}

export function parseExcludeKeywords(raw: string): string[] {
  return raw
    .split(/[,，、]+/)
    .map((item) => item.trim())
    .filter(Boolean)
}

function parseIntOr(raw: string, fallback: number, min: number): number {
  const value = Number.parseInt(raw, 10)
  return Number.isFinite(value) && value >= min ? value : fallback
}

function formToSettings(form: SettingsFormState): InboxSettings {
  return {
    silenceMinutes: parseIntOr(form.silenceMinutes, 20, 0),
    activeWindowHours: parseIntOr(form.activeWindowHours, 48, 1),
    excludeTitleKeywords: parseExcludeKeywords(form.excludeKeywords),
    patrolAgent: form.patrolAgent.trim(),
    sampleLimit: parseIntOr(form.sampleLimit, 50, 1),
    patrolTimeoutSeconds: parseIntOr(form.patrolTimeoutSeconds, 180, 10),
    magpieBin: form.magpieBin.trim()
  }
}

const ticketsAtom = atom<InboxTicket[]>([])
const botsAtom = atom<BotInfo[]>([])
const agentsAtom = atom<AgentOption[]>([])
const activeTabAtom = atom<'pending' | 'archived'>('inbox.activeTab', 'pending', { persist: 'plugin' })
const loadingAtom = atom<boolean>(false)
const scanningAtom = atom<boolean>(false)
const busyKeyAtom = atom<string | null>(null)
const noticeAtom = atom<NoticeState>(null)
const draftsAtom = atom<Record<string, string>>({})
const targetBotsAtom = atom<Record<string, string>>({})
const expandedAtom = atom<Record<string, boolean>>({})

const settingsOpenAtom = atom<boolean>(false)
const settingsFormAtom = atom<SettingsFormState>(defaultFormState())
const savingSettingsAtom = atom<boolean>(false)

function fileBasename(filePath: string): string {
  const normalized = filePath.replace(/\\/g, '/')
  const parts = normalized.split('/').filter(Boolean)
  return parts[parts.length - 1] || filePath
}

function formatSilence(minutes: number): string {
  if (!Number.isFinite(minutes) || minutes <= 0) return '刚刚'
  if (minutes < 60) return `${Math.round(minutes)} 分钟`
  const hours = Math.floor(minutes / 60)
  const mins = Math.round(minutes % 60)
  return mins > 0 ? `${hours} 小时 ${mins} 分钟` : `${hours} 小时`
}

function sourceLabel(ticket: InboxTicket): string {
  if (ticket.source === 'orca') {
    return ticket.agent ? `Orca · ${ticket.agent}` : 'Orca 会话'
  }
  if (ticket.source === 'magpie') {
    return ticket.agent ? `Magpie · ${ticket.agent}` : 'Magpie 会话'
  }
  if (ticket.source === 'bot_chat') {
    return ticket.bot ? `Bot · ${ticket.bot}` : 'Bot'
  }
  if (ticket.source === 'worktree') return '工作区'
  return '外部会话'
}

function sourceTone(source: TicketSource): Tone {
  if (source === 'orca') return 'accent'
  if (source === 'magpie') return 'warning'
  if (source === 'bot_chat') return 'accent'
  if (source === 'worktree') return 'warning'
  return 'neutral'
}

function reasonLabel(reason: string): string {
  if (reason === 'file_and_question') return '文件 + 待回复'
  if (reason === 'file') return '待阅文件'
  return '待回复'
}

function statusLabel(status: TicketStatus): string {
  if (status === 'done') return '已归档'
  if (status === 'snoozed') return '已暂缓'
  if (status === 'ignored') return '已忽略'
  return '待处理'
}

function statusTone(status: TicketStatus): Tone {
  if (status === 'done') return 'success'
  if (status === 'snoozed') return 'warning'
  return 'neutral'
}

function ticketSnippet(ticket: InboxTicket): string {
  return ticket.summary || ticket.last_said || ticket.last_asked || '暂无摘要'
}

function ticketPreview(ticket: InboxTicket): string {
  const compact = ticketSnippet(ticket).replace(/\s+/g, ' ').trim()
  if (compact.length <= PREVIEW_MAX_CHARS) return compact
  return `${compact.slice(0, PREVIEW_MAX_CHARS)}…`
}

function setDraft(key: string, value: string): void {
  update(draftsAtom, (prev) => ({ ...prev, [key]: value }))
}

function setTargetBot(key: string, value: string): void {
  update(targetBotsAtom, (prev) => ({ ...prev, [key]: value }))
}

function setExpanded(key: string, open: boolean): void {
  update(expandedAtom, (prev) => ({ ...prev, [key]: open }))
}

function patchSettingsForm(patch: Partial<SettingsFormState>): void {
  update(settingsFormAtom, (prev) => ({ ...prev, ...patch }))
}

async function loadSettings(): Promise<void> {
  try {
    const res = await plugin.request('inbox.getSettings')
    set(settingsFormAtom, settingsToForm(res))
  } catch {
    // Keep default form state if settings endpoint is unavailable
  }
}

async function loadAgents(): Promise<void> {
  try {
    const res = await plugin.request('inbox.listAgents')
    set(agentsAtom, res.agents || [])
  } catch {
    set(agentsAtom, [])
  }
}

async function refresh(): Promise<void> {
  set(loadingAtom, true)
  try {
    const res = await plugin.request('inbox.listTickets')
    set(ticketsAtom, res.tickets)
    set(botsAtom, res.bots)
  } catch (err) {
    set(noticeAtom, {
      tone: 'danger',
      text: `加载工单失败：${err instanceof Error ? err.message : String(err)}`
    })
  } finally {
    set(loadingAtom, false)
  }
}

async function runScan(): Promise<void> {
  set(scanningAtom, true)
  try {
    const res = await plugin.request('inbox.runScan')
    set(noticeAtom, { tone: res.ok ? 'success' : 'warning', text: res.message })
    await refresh()
  } catch (err) {
    set(noticeAtom, {
      tone: 'danger',
      text: `巡检失败：${err instanceof Error ? err.message : String(err)}`
    })
  } finally {
    set(scanningAtom, false)
  }
}

async function saveSettings(): Promise<void> {
  set(savingSettingsAtom, true)
  try {
    const payload = formToSettings(read(settingsFormAtom))
    const res = await plugin.request('inbox.saveSettings', payload)
    if (res.ok) {
      set(settingsFormAtom, settingsToForm(res.settings))
      set(noticeAtom, { tone: 'success', text: res.message || '设置已保存' })
      set(settingsOpenAtom, false)
    } else {
      set(noticeAtom, { tone: 'danger', text: res.message || '保存设置失败' })
    }
  } catch (err) {
    set(noticeAtom, {
      tone: 'danger',
      text: `保存设置失败：${err instanceof Error ? err.message : String(err)}`
    })
  } finally {
    set(savingSettingsAtom, false)
  }
}

async function openFile(filePath: string, workspacePath?: string | null): Promise<void> {
  try {
    const res = await plugin.request('inbox.openFile', {
      path: filePath,
      workspacePath: workspacePath ?? null
    })
    if (!res.ok) {
      set(noticeAtom, { tone: 'danger', text: res.message || `无法打开文件：${filePath}` })
    } else if (res.fallback === 'parent_dir' && res.message) {
      set(noticeAtom, { tone: 'warning', text: res.message })
    }
  } catch (err) {
    set(noticeAtom, {
      tone: 'danger',
      text: `打开文件失败：${err instanceof Error ? err.message : String(err)}`
    })
  }
}

async function sendReply(key: string): Promise<void> {
  const replyText = (read(draftsAtom)[key] || '').trim()
  if (!replyText) {
    set(noticeAtom, { tone: 'warning', text: '请先输入回复或转派指令' })
    return
  }
  const targetBot = read(targetBotsAtom)[key] || '__original__'
  set(busyKeyAtom, key)
  try {
    const res = await plugin.request('inbox.sendReply', { key, targetBot, replyText })
    if (res.ok) {
      setDraft(key, '')
      set(noticeAtom, { tone: 'success', text: res.message })
      await refresh()
    } else {
      set(noticeAtom, { tone: 'danger', text: res.message })
    }
  } catch (err) {
    set(noticeAtom, {
      tone: 'danger',
      text: `发送失败：${err instanceof Error ? err.message : String(err)}`
    })
  } finally {
    set(busyKeyAtom, null)
  }
}

async function updateStatus(key: string, status: TicketStatus): Promise<void> {
  set(busyKeyAtom, key)
  try {
    const res = await plugin.request('inbox.updateStatus', { key, status })
    if (res.ok) {
      const label = status === 'done' ? '已阅归档' : status === 'snoozed' ? '已暂缓' : '已恢复待办'
      set(noticeAtom, { tone: 'success', text: `工单${label}` })
      await refresh()
    } else {
      set(noticeAtom, { tone: 'danger', text: res.message || '更新状态失败' })
    }
  } catch (err) {
    set(noticeAtom, {
      tone: 'danger',
      text: `更新状态失败：${err instanceof Error ? err.message : String(err)}`
    })
  } finally {
    set(busyKeyAtom, null)
  }
}

async function deleteTicket(key: string): Promise<void> {
  set(busyKeyAtom, key)
  try {
    const res = await plugin.request('inbox.deleteTicket', { key })
    if (res.ok) {
      set(noticeAtom, { tone: 'success', text: res.message || '工单已删除' })
      await refresh()
    } else {
      set(noticeAtom, { tone: 'danger', text: res.message || '删除工单失败' })
    }
  } catch (err) {
    set(noticeAtom, {
      tone: 'danger',
      text: `删除工单失败：${err instanceof Error ? err.message : String(err)}`
    })
  } finally {
    set(busyKeyAtom, null)
  }
}

export function setup(ctx: PanelContext): void {
  ctx.subscriptions.push(
    plugin.on('inbox.changed', () => {
      void refresh()
    })
  )
  void Promise.all([refresh(), loadSettings(), loadAgents()])
}

export default function Panel() {
  const tickets = read(ticketsAtom)
  const bots = read(botsAtom)
  const agents = read(agentsAtom)
  const activeTab = read(activeTabAtom)
  const loading = read(loadingAtom)
  const scanning = read(scanningAtom)
  const busyKey = read(busyKeyAtom)
  const notice = read(noticeAtom)
  const drafts = read(draftsAtom)
  const targetBots = read(targetBotsAtom)
  const expanded = read(expandedAtom)

  const settingsOpen = read(settingsOpenAtom)
  const settingsForm = read(settingsFormAtom)
  const savingSettings = read(savingSettingsAtom)

  const pendingTickets = tickets.filter((t) => t.status === 'pending')
  const archivedTickets = tickets.filter((t) => t.status !== 'pending')

  const agentOptions = [
    { value: '__default__', label: '跟随 Orca 默认 Agent' },
    ...agents
      .filter((a) => a.supported)
      .map((a) => ({ value: a.id, label: a.default ? `${a.name}（Orca 默认）` : a.name }))
  ]
  if (settingsForm.patrolAgent && !agentOptions.some((o) => o.value === settingsForm.patrolAgent)) {
    agentOptions.push({ value: settingsForm.patrolAgent, label: settingsForm.patrolAgent })
  }

  if (settingsOpen) {
    return (
      <Stack gap="sm">
        <Row justify="between" align="center">
          <Button
            size="xs"
            variant="ghost"
            onPress={() => set(settingsOpenAtom, false)}
          >
            ← 返回收件箱
          </Button>
          <Heading level={2}>收件箱设置</Heading>
        </Row>

        {notice ? <Callout tone={notice.tone} title={notice.text} /> : null}

        <Card>
          <Stack gap="sm">
            <Select
              label="巡检用的 Agent"
              value={settingsForm.patrolAgent || '__default__'}
              options={agentOptions}
              onChange={(val) => patchSettingsForm({ patrolAgent: val === '__default__' ? '' : val })}
            />
            <Text muted size="xs">
              巡检时由这个 Agent 判断哪些会话需要处理
            </Text>

            <Field
              label="待办延时（分钟）"
              description="Agent 发出最后一条消息后超过该时间未继续，即收入待办"
            >
              <Input
                label="待办延时（分钟）"
                labelHidden
                value={settingsForm.silenceMinutes}
                placeholder="20"
                onChange={(val) => patchSettingsForm({ silenceMinutes: val })}
              />
            </Field>

            <Field
              label="只看最近几小时的对话"
              description="例如填 48，表示只扫描过去 48 小时内有过活动的会话"
            >
              <Input
                label="只看最近几小时的对话"
                labelHidden
                value={settingsForm.activeWindowHours}
                placeholder="48"
                onChange={(val) => patchSettingsForm({ activeWindowHours: val })}
              />
            </Field>

            <Field
              label="每次巡检最多送多少条会话给 Agent"
              description="超过这个数量的会话本轮不送，留给下一轮"
            >
              <Input
                label="每次巡检最多送多少条会话给 Agent"
                labelHidden
                value={settingsForm.sampleLimit}
                placeholder="50"
                onChange={(val) => patchSettingsForm({ sampleLimit: val })}
              />
            </Field>

            <Field
              label="Agent 响应超时（秒）"
              description="超过这个时间没回结果就算本轮失败，不计入已处理"
            >
              <Input
                label="Agent 响应超时（秒）"
                labelHidden
                value={settingsForm.patrolTimeoutSeconds}
                placeholder="180"
                onChange={(val) => patchSettingsForm({ patrolTimeoutSeconds: val })}
              />
            </Field>

            <Input
              label="忽略包含这些词的会话（中英文逗号分隔）"
              value={settingsForm.excludeKeywords}
              placeholder="巡检, patrol, heartbeat"
              onChange={(val) => patchSettingsForm({ excludeKeywords: val })}
            />

            <Input
              label="magpie 可执行文件（可选）"
              value={settingsForm.magpieBin}
              placeholder="留空则从 PATH 里找 magpie"
              onChange={(val) => patchSettingsForm({ magpieBin: val })}
            />

            <Row gap="xs">
              <Button
                size="xs"
                variant="solid"
                tone="accent"
                icon="check"
                disabled={savingSettings}
                onPress={saveSettings}
              >
                {savingSettings ? '保存中...' : '保存设置'}
              </Button>
              <Button
                size="xs"
                variant="ghost"
                onPress={() => set(settingsOpenAtom, false)}
              >
                ← 返回收件箱
              </Button>
            </Row>
          </Stack>
        </Card>
      </Stack>
    )
  }

  return (
    <Stack gap="sm">
      <Row justify="between" align="center">
        <Row gap="xs" align="center">
          <Heading level={2}>Agent 收件箱</Heading>
          <Badge tone={pendingTickets.length > 0 ? 'accent' : 'neutral'}>
            {pendingTickets.length}
          </Badge>
        </Row>
        <Row gap="xs">
          <Button
            size="xs"
            variant="ghost"
            icon="settings"
            onPress={() => set(settingsOpenAtom, true)}
          >
            设置
          </Button>
          <Button
            size="xs"
            variant="ghost"
            icon="search"
            disabled={scanning || loading}
            onPress={runScan}
          >
            巡检
          </Button>
          <Button
            size="xs"
            variant="ghost"
            icon="refresh"
            disabled={loading || scanning}
            onPress={refresh}
          >
            刷新
          </Button>
        </Row>
      </Row>

      {notice ? <Callout tone={notice.tone} title={notice.text} /> : null}

      <Tabs
        label="工单分类"
        value={activeTab}
        onChange={(value) => set(activeTabAtom, value === 'archived' ? 'archived' : 'pending')}
      >
        <Tab value="pending" label={`待处理 (${pendingTickets.length})`}>
          {loading && tickets.length === 0 ? (
            <Spinner label="正在加载工单" />
          ) : pendingTickets.length === 0 ? (
            <EmptyState
              icon="check"
              title="暂无待处理工单"
              description="所有会话都已处理，可点击「巡检」或「刷新」检查新动态。"
            />
          ) : (
            <Stack gap="sm">
              {pendingTickets.map((ticket, index) => {
                const isBusy = busyKey === ticket.key
                const draft = drafts[ticket.key] || ''
                const selectedBot = targetBots[ticket.key] || '__original__'
                const isExpanded =
                  expanded[ticket.key] !== undefined ? expanded[ticket.key] : index === 0
                const originalLabel =
                  ticket.source === 'bot_chat' && ticket.bot
                    ? `原路发回 (${ticket.bot})`
                    : '原路发回（复制到剪贴板）'
                const botOptions = [
                  { value: '__original__', label: originalLabel },
                  ...bots.map((b) => ({
                    value: b.name,
                    label: b.agent ? `${b.name} (${b.agent})` : b.name
                  }))
                ]

                return (
                  <Card key={ticket.key}>
                    <Stack gap="xs">
                      <Row justify="between" align="center" wrap>
                        <Row gap="xs" align="center" wrap>
                          <Badge tone={sourceTone(ticket.source)}>{sourceLabel(ticket)}</Badge>
                          <Badge tone="neutral">{reasonLabel(ticket.reason)}</Badge>
                        </Row>
                        <Text muted size="xs">
                          静默 {formatSilence(ticket.silence_minutes)}
                        </Text>
                      </Row>

                      <Text weight="semibold" size="sm">
                        {ticket.title}
                      </Text>

                      <Row gap="xs" align="start">
                        <Text muted size="xs">
                          {ticketPreview(ticket)}
                        </Text>
                        <IconButton
                          size="xs"
                          variant="ghost"
                          icon="info"
                          label="查看全文"
                          tooltip={ticketSnippet(ticket)}
                        />
                      </Row>

                      {ticket.files.length > 0 ? (
                        <Row gap="xs" wrap>
                          {ticket.files.map((filePath) => (
                            <Button
                              key={filePath}
                              size="xs"
                              variant="outline"
                              icon="file-text"
                              tooltip={filePath}
                              onPress={() => openFile(filePath, ticket.workspace_path)}
                            >
                              {fileBasename(filePath)}
                            </Button>
                          ))}
                        </Row>
                      ) : null}

                      <Collapsible
                        title="回复与处理"
                        open={isExpanded}
                        onChange={(open) => setExpanded(ticket.key, open)}
                      >
                        <Stack gap="xs">
                          <Select
                            label="目标 Bot"
                            labelHidden
                            value={selectedBot}
                            options={botOptions}
                            disabled={isBusy}
                            onChange={(val) => setTargetBot(ticket.key, val)}
                          />
                          <Textarea
                            label="回复内容"
                            labelHidden
                            rows={2}
                            placeholder="输入回复或转派指令..."
                            value={draft}
                            disabled={isBusy}
                            onChange={(val) => setDraft(ticket.key, val)}
                            onSubmit={() => sendReply(ticket.key)}
                          />
                          <Row gap="xs" wrap>
                            <Button
                              size="xs"
                              variant="solid"
                              tone="accent"
                              icon="check"
                              disabled={isBusy || !draft.trim()}
                              onPress={() => sendReply(ticket.key)}
                            >
                              发送并归档
                            </Button>
                            <Button
                              size="xs"
                              variant="outline"
                              disabled={isBusy}
                              onPress={() => updateStatus(ticket.key, 'done')}
                            >
                              已阅归档
                            </Button>
                            <Button
                              size="xs"
                              variant="ghost"
                              disabled={isBusy}
                              onPress={() => updateStatus(ticket.key, 'snoozed')}
                            >
                              暂缓
                            </Button>
                            <Button
                              size="xs"
                              variant="ghost"
                              tone="danger"
                              icon="delete"
                              disabled={isBusy}
                              onPress={() => deleteTicket(ticket.key)}
                            >
                              删除
                            </Button>
                          </Row>
                        </Stack>
                      </Collapsible>
                    </Stack>
                  </Card>
                )
              })}
            </Stack>
          )}
        </Tab>

        <Tab value="archived" label={`已归档 (${archivedTickets.length})`}>
          {archivedTickets.length === 0 ? (
            <EmptyState
              icon="blocks"
              title="暂无已归档工单"
              description="已处理、已暂缓或已忽略的工单会显示在这里。"
            />
          ) : (
            <Stack gap="sm">
              {archivedTickets.map((ticket) => {
                const isBusy = busyKey === ticket.key
                return (
                  <Card key={ticket.key}>
                    <Stack gap="xs">
                      <Row justify="between" align="center" wrap>
                        <Row gap="xs" align="center" wrap>
                          <Badge tone={statusTone(ticket.status)}>
                            {statusLabel(ticket.status)}
                          </Badge>
                          <Badge tone={sourceTone(ticket.source)}>{sourceLabel(ticket)}</Badge>
                        </Row>
                        <Text muted size="xs">
                          静默 {formatSilence(ticket.silence_minutes)}
                        </Text>
                      </Row>

                      <Text weight="semibold" size="sm">
                        {ticket.title}
                      </Text>

                      {ticket.resolution_note ? (
                        <Text muted size="xs">
                          {ticket.resolution_note}
                        </Text>
                      ) : (
                        <Text muted size="xs">
                          {ticketPreview(ticket)}
                        </Text>
                      )}

                      {ticket.files.length > 0 ? (
                        <Row gap="xs" wrap>
                          {ticket.files.map((filePath) => (
                            <Button
                              key={filePath}
                              size="xs"
                              variant="outline"
                              icon="file-text"
                              tooltip={filePath}
                              onPress={() => openFile(filePath, ticket.workspace_path)}
                            >
                              {fileBasename(filePath)}
                            </Button>
                          ))}
                        </Row>
                      ) : null}

                      <Row gap="xs">
                        <Button
                          size="xs"
                          variant="ghost"
                          icon="refresh"
                          disabled={isBusy}
                          onPress={() => updateStatus(ticket.key, 'pending')}
                        >
                          恢复待办
                        </Button>
                        <Button
                          size="xs"
                          variant="ghost"
                          tone="danger"
                          icon="delete"
                          disabled={isBusy}
                          onPress={() => deleteTicket(ticket.key)}
                        >
                          删除
                        </Button>
                      </Row>
                    </Stack>
                  </Card>
                )
              })}
            </Stack>
          )}
        </Tab>
      </Tabs>
    </Stack>
  )
}
