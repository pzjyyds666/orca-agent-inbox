// Tests src/panel.tsx with mocked worker requests via orca/testing.
import { assert, mockHost, mount, test } from 'orca/testing'
import * as panel from './panel'
import type { BotInfo, InboxSettings, InboxTicket, McpSourceConfig, TicketStatus } from './protocol'

function makeTickets(): InboxTicket[] {
  return [
    {
      key: 'bot_chat:BotAlpha:c1',
      source: 'bot_chat',
      bot: 'BotAlpha',
      chat_id: 'c1',
      title: '日报待审阅',
      summary: '已生成今日报告，请查收',
      reason: 'file_and_question',
      files: ['/workspace/demo/report.md'],
      last_activity_at: 2000,
      silence_minutes: 45,
      status: 'pending'
    },
    {
      key: 'worktree:wt1',
      source: 'worktree',
      bot: null,
      workspace_path: '/workspace/demo',
      title: '分支合并确认',
      summary: '测试已全部通过，是否合并？',
      reason: 'question',
      files: [],
      last_activity_at: 1000,
      silence_minutes: 20,
      status: 'done',
      resolution_note: '已原路确认'
    }
  ]
}

const bots: BotInfo[] = [
  { name: 'BotAlpha', agent: 'claude' },
  { name: 'BotBeta', agent: 'antigravity' },
  { name: 'BotGamma', agent: 'codebuddy' }
]

function makeDefaultSettings(): InboxSettings {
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

test('parseExcludeKeywords splits by English comma, Chinese comma, and ideographic comma', () => {
  assert.deepEqual(
    panel.parseExcludeKeywords('巡检, patrol，heartbeat、noise , '),
    ['巡检', 'patrol', 'heartbeat', 'noise']
  )
})

test('renders tickets, opens files, sends reply to selected bot, and switches tabs', async () => {
  const tickets = makeTickets()
  const openedFiles: string[] = []
  const sentReplies: Array<{ key: string; targetBot: string; replyText: string }> = []
  const statusUpdates: Array<{ key: string; status: TicketStatus }> = []

  const host = mockHost({
    requests: {
      'inbox.listTickets': () => ({
        tickets: tickets.map((t) => ({ ...t })),
        bots,
        updatedAt: '2026-12-18T21:00:00Z'
      }),
      'inbox.getSettings': () => makeDefaultSettings(),
      'inbox.openFile': ({ path }) => {
        openedFiles.push(path)
        return { ok: true, openedPath: path }
      },
      'inbox.sendReply': ({ key, targetBot, replyText }) => {
        sentReplies.push({ key, targetBot, replyText })
        const target = tickets.find((t) => t.key === key)
        if (target) {
          target.status = 'done'
          target.resolution_note = `已转派给 ${targetBot}: ${replyText}`
        }
        return {
          ok: true,
          mode: targetBot === '__original__' ? 'bot_chat' : 'handoff',
          message: `已转派给 ${targetBot}`,
          ticket: target
        }
      },
      'inbox.updateStatus': ({ key, status }) => {
        statusUpdates.push({ key, status })
        const target = tickets.find((t) => t.key === key)
        if (target) target.status = status
        return { ok: true, ticket: target }
      },
      'inbox.runScan': () => ({ ok: true, added: 0, total: tickets.length, message: '巡检完成：暂无新工单' })
    }
  })

  const view = await mount(panel, { host })
  assert.ok(view.find({ text: 'Agent 收件箱' }))
  assert.equal(view.find({ role: 'status' })?.text, '1')
  assert.ok(view.find({ text: '日报待审阅' }))
  assert.ok(view.find({ text: 'Bot · BotAlpha' }))
  assert.ok(view.find({ text: '静默 45 分钟' }))

  await view.press({ type: 'Button', text: 'report.md' })
  assert.deepEqual(openedFiles, ['/workspace/demo/report.md'])

  await view.select({ label: '目标 Bot' }, 'BotBeta')
  await view.type({ label: '回复内容' }, '请 BotBeta 复核后发布')
  await view.press({ text: '发送并归档' })

  assert.deepEqual(sentReplies, [
    { key: 'bot_chat:BotAlpha:c1', targetBot: 'BotBeta', replyText: '请 BotBeta 复核后发布' }
  ])
  assert.equal(view.find({ role: 'status' })?.text, '0')
  assert.ok(view.find({ label: '暂无待处理工单' }))

  await view.select({ label: '工单分类' }, 'archived')
  assert.ok(view.find({ text: '分支合并确认' }))
  await view.press({ text: '恢复待办' })
  assert.deepEqual(statusUpdates, [{ key: 'bot_chat:BotAlpha:c1', status: 'pending' }])

  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
  await view.unmount()
})

test('switches to standalone settings page, hides ticket list, supports stdio/http MCP and Chinese comma keywords', async () => {
  let currentSettings = makeDefaultSettings()
  const savedPayloads: InboxSettings[] = []
  const testedConfigs: McpSourceConfig[] = []

  const host = mockHost({
    requests: {
      'inbox.listTickets': () => ({
        tickets: makeTickets(),
        bots,
        updatedAt: null
      }),
      'inbox.getSettings': () => currentSettings,
      'inbox.saveSettings': (input: InboxSettings) => {
        currentSettings = input
        savedPayloads.push(input)
        return { ok: true, settings: input, message: '设置已保存' }
      },
      'inbox.testMcp': (config: McpSourceConfig) => {
        testedConfigs.push(config)
        return {
          ok: true,
          tools: ['search_sessions', 'read_session'],
          selectedTool: 'search_sessions',
          message: '连接成功，发现 2 个工具（将自动使用 search_sessions）'
        }
      }
    }
  })

  const view = await mount(panel, { host })

  // Inbox list is visible initially, settings page is not
  assert.ok(view.find({ label: '工单分类' }))
  assert.equal(view.find({ label: '数据源模式' }), null)

  // Open standalone settings page -> ticket list and Tabs must be completely hidden
  await view.press({ type: 'Button', text: '设置' })
  assert.equal(view.find({ label: '工单分类' }), null)
  assert.equal(view.find({ text: '日报待审阅' }), null)
  assert.ok(view.find({ label: '数据源模式' }))
  assert.ok(view.find({ label: '多久没回复算待办（分钟）' }))
  assert.ok(view.find({ label: '只看最近几小时的对话' }))
  assert.ok(view.find({ label: '忽略包含这些词的会话（中英文逗号分隔）' }))

  // Tool name and query inputs must NOT exist
  assert.equal(view.find({ label: '工具名' }), null)
  assert.equal(view.find({ label: '查询词' }), null)

  // Enter Chinese/English comma-separated keywords (appends to existing value)
  await view.type(
    { label: '忽略包含这些词的会话（中英文逗号分隔）' },
    '，alpha、beta'
  )

  // Switch to 'both' mode -> stdio one-line command input appears
  await view.select({ label: '数据源模式' }, 'both')
  assert.ok(view.find({ label: '连接方式' }))
  assert.ok(view.find({ label: '启动命令（一行完整命令）' }))
  await view.type({ label: '启动命令（一行完整命令）' }, '/usr/local/bin/demo-mcp --stdio')

  // Test stdio connection
  await view.press({ type: 'Button', text: '测试连接' })
  assert.equal(testedConfigs.length, 1)
  assert.equal(testedConfigs[0].transport, 'stdio')
  assert.equal(testedConfigs[0].commandLine, '/usr/local/bin/demo-mcp --stdio')
  assert.ok(view.find({ text: '可用工具：search_sessions, read_session' }))

  // Switch to HTTP transport -> URL and optional header inputs appear
  await view.select({ label: '连接方式' }, 'http')
  assert.ok(view.find({ label: '服务地址 (URL)' }))
  assert.ok(view.find({ label: 'Bearer Token / Header（可选）' }))
  await view.type({ label: '服务地址 (URL)' }, 'http://127.0.0.1:3000/mcp')

  // Save settings -> returns to inbox list automatically
  await view.press({ type: 'Button', text: '保存设置' })
  assert.equal(savedPayloads.length, 1)
  assert.equal(savedPayloads[0].sourceMode, 'both')
  assert.deepEqual(savedPayloads[0].excludeTitleKeywords, [
    '巡检',
    'patrol',
    'heartbeat',
    'alpha',
    'beta'
  ])
  assert.equal(savedPayloads[0].mcp.transport, 'http')
  assert.equal(savedPayloads[0].mcp.url, 'http://127.0.0.1:3000/mcp')
  assert.ok(view.find({ label: '工单分类' }))

  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
  await view.unmount()
})
