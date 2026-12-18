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
      command: '',
      args: [],
      searchToolName: 'search_sessions',
      searchQuery: 'session',
      limit: 20
    }
  }
}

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

  // Open file button
  await view.press({ type: 'Button', text: 'report.md' })
  assert.deepEqual(openedFiles, ['/workspace/demo/report.md'])

  // Select target bot, type reply, and send
  await view.select({ label: '目标 Bot' }, 'BotBeta')
  await view.type({ label: '回复内容' }, '请 BotBeta 复核后发布')
  await view.press({ text: '发送并归档' })

  assert.deepEqual(sentReplies, [
    { key: 'bot_chat:BotAlpha:c1', targetBot: 'BotBeta', replyText: '请 BotBeta 复核后发布' }
  ])
  assert.equal(view.find({ role: 'status' })?.text, '0')
  assert.ok(view.find({ label: '暂无待处理工单' }))

  // Switch to archived tab and restore one ticket
  await view.select({ label: '工单分类' }, 'archived')
  assert.ok(view.find({ text: '分支合并确认' }))
  await view.press({ text: '恢复待办' })
  assert.deepEqual(statusUpdates, [{ key: 'bot_chat:BotAlpha:c1', status: 'pending' }])

  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
  await view.unmount()
})

test('toggles settings drawer, renders MCP config when selected, tests connection, and saves settings', async () => {
  let currentSettings = makeDefaultSettings()
  const savedPayloads: InboxSettings[] = []
  const testedConfigs: McpSourceConfig[] = []

  const host = mockHost({
    requests: {
      'inbox.listTickets': () => ({
        tickets: [],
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
          message: '连接成功，发现 2 个工具'
        }
      }
    }
  })

  const view = await mount(panel, { host })

  // Settings panel is initially closed
  assert.equal(view.find({ label: '数据源模式' }), null)

  // Open settings panel
  await view.press({ type: 'Button', text: '设置' })
  assert.ok(view.find({ label: '数据源模式' }))
  assert.equal(view.find({ label: '启动命令' }), null)

  // Switch to 'both' mode -> MCP fields appear
  await view.select({ label: '数据源模式' }, 'both')
  assert.ok(view.find({ label: '启动命令' }))
  assert.ok(view.find({ label: '工具名' }))

  await view.type({ label: '启动命令' }, '/usr/local/bin/demo-mcp')
  await view.type({ label: '启动参数' }, '--stdio --verbose')
  await view.press({ type: 'Button', text: '测试连接' })

  assert.equal(testedConfigs.length, 1)
  assert.equal(testedConfigs[0].command, '/usr/local/bin/demo-mcp')
  assert.deepEqual(testedConfigs[0].args, ['--stdio', '--verbose'])
  assert.ok(view.find({ text: '可用工具：search_sessions, read_session' }))

  await view.press({ type: 'Button', text: '保存设置' })
  assert.equal(savedPayloads.length, 1)
  assert.equal(savedPayloads[0].sourceMode, 'both')
  assert.equal(savedPayloads[0].mcp.enabled, true)
  assert.equal(savedPayloads[0].mcp.command, '/usr/local/bin/demo-mcp')

  // Collapse settings drawer
  await view.press({ type: 'Button', text: '收起' })
  assert.equal(view.find({ label: '数据源模式' }), null)

  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
  await view.unmount()
})
