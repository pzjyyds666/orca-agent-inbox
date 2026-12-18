// Tests src/panel.tsx with mocked worker requests via orca/testing.
import { assert, mockHost, mount, test } from 'orca/testing'
import * as panel from './panel'
import type { AgentOption, BotInfo, InboxSettings, InboxTicket, TicketStatus } from './protocol'

const LONG_SUMMARY =
  '已生成今日报告，请查收：' + '这是一段很长很长的摘要内容用来测试两行截断效果。'.repeat(8)

function makeTickets(): InboxTicket[] {
  return [
    {
      key: 'session:session_a',
      source: 'orca',
      agent: 'codebuddy',
      bot: null,
      session_id: 'session_a',
      title: '日报待审阅',
      summary: LONG_SUMMARY,
      reason: 'file_and_question',
      files: ['/workspace/demo/report.md'],
      last_activity_at: 2000,
      silence_minutes: 45,
      status: 'pending'
    },
    {
      key: 'session:session_b',
      source: 'magpie',
      agent: 'claude',
      bot: null,
      session_id: 'session_b',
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
  { name: 'BotBeta', agent: 'antigravity' }
]

const agents: AgentOption[] = [
  { id: 'claude', name: 'Claude', default: false, supported: true },
  { id: 'codebuddy', name: 'CodeBuddy', default: true, supported: true },
  { id: 'trae', name: 'Trae', default: false, supported: false }
]

function makeDefaultSettings(): InboxSettings {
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

test('parseExcludeKeywords splits by English comma, Chinese comma, and ideographic comma', () => {
  assert.deepEqual(
    panel.parseExcludeKeywords('巡检, patrol，heartbeat、noise , '),
    ['巡检', 'patrol', 'heartbeat', 'noise']
  )
})

test('renders tickets with two-line preview, opens files, sends reply, archives and deletes', async () => {
  const tickets = makeTickets()
  const openedFiles: string[] = []
  const sentReplies: Array<{ key: string; targetBot: string; replyText: string }> = []
  const statusUpdates: Array<{ key: string; status: TicketStatus }> = []
  const deleted: string[] = []

  const host = mockHost({
    requests: {
      'inbox.listTickets': () => ({
        tickets: tickets.map((t) => ({ ...t })),
        bots,
        updatedAt: '2026-12-18T21:00:00Z'
      }),
      'inbox.getSettings': () => makeDefaultSettings(),
      'inbox.listAgents': () => ({ ok: true, agents }),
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
      'inbox.deleteTicket': ({ key }) => {
        deleted.push(key)
        const idx = tickets.findIndex((t) => t.key === key)
        if (idx >= 0) tickets.splice(idx, 1)
        return { ok: true, message: '工单已删除' }
      },
      'inbox.runScan': () => ({ ok: true, added: 0, total: tickets.length, message: '巡检完成：暂无新工单' })
    }
  })

  const view = await mount(panel, { host })
  assert.ok(view.find({ text: 'Agent 收件箱' }))
  assert.equal(view.find({ role: 'status' })?.text, '1')
  assert.ok(view.find({ text: '日报待审阅' }))
  assert.ok(view.find({ text: 'Orca · codebuddy' }))
  assert.ok(view.find({ text: '静默 45 分钟' }))

  // 两行预览截断 + 省略号；完整全文挂在查看全文按钮上
  const preview = LONG_SUMMARY.slice(0, 50) + '…'
  assert.ok(view.find({ text: preview }))
  assert.ok(view.find({ label: '查看全文' }))

  await view.press({ type: 'Button', text: 'report.md' })
  assert.deepEqual(openedFiles, ['/workspace/demo/report.md'])

  await view.select({ label: '目标 Bot' }, 'BotBeta')
  await view.type({ label: '回复内容' }, '请 BotBeta 复核后发布')
  await view.press({ text: '发送并归档' })

  assert.deepEqual(sentReplies, [
    { key: 'session:session_a', targetBot: 'BotBeta', replyText: '请 BotBeta 复核后发布' }
  ])
  assert.equal(view.find({ role: 'status' })?.text, '0')
  assert.ok(view.find({ label: '暂无待处理工单' }))

  await view.select({ label: '工单分类' }, 'archived')
  assert.ok(view.find({ text: '分支合并确认' }))
  assert.ok(view.find({ text: 'Magpie · claude' }))
  await view.press({ text: '恢复待办' })
  assert.deepEqual(statusUpdates, [{ key: 'session:session_a', status: 'pending' }])

  // 恢复后归档页只剩 session_b；点「删除」→ 调用 inbox.deleteTicket
  await view.press({ type: 'Button', text: '删除' })
  assert.deepEqual(deleted, ['session:session_b'])

  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
  await view.unmount()
})

test('settings page shows patrol agent select and saves the new settings schema', async () => {
  let currentSettings = makeDefaultSettings()
  const savedPayloads: InboxSettings[] = []

  const host = mockHost({
    requests: {
      'inbox.listTickets': () => ({
        tickets: makeTickets(),
        bots,
        updatedAt: null
      }),
      'inbox.getSettings': () => currentSettings,
      'inbox.listAgents': () => ({ ok: true, agents }),
      'inbox.saveSettings': (input: InboxSettings) => {
        currentSettings = input
        savedPayloads.push(input)
        return { ok: true, settings: input, message: '设置已保存' }
      }
    }
  })

  const view = await mount(panel, { host })

  assert.ok(view.find({ label: '工单分类' }))
  assert.equal(view.find({ label: '巡检用的 Agent' }), null)

  await view.press({ type: 'Button', text: '设置' })
  assert.equal(view.find({ label: '工单分类' }), null)
  assert.equal(view.find({ text: '日报待审阅' }), null)
  assert.ok(view.find({ label: '巡检用的 Agent' }))
  assert.ok(view.find({ label: '待办延时（分钟）' }))
  assert.ok(view.find({ label: '只看最近几小时的对话' }))
  assert.ok(view.find({ label: '每次巡检最多送多少条会话给 Agent' }))
  assert.ok(view.find({ label: '忽略包含这些词的会话（中英文逗号分隔）' }))

  await view.select({ label: '巡检用的 Agent' }, 'claude')
  await view.type(
    { label: '忽略包含这些词的会话（中英文逗号分隔）' },
    '，alpha、beta'
  )

  await view.press({ type: 'Button', text: '保存设置' })
  assert.equal(savedPayloads.length, 1)
  assert.equal(savedPayloads[0].patrolAgent, 'claude')
  assert.deepEqual(savedPayloads[0].excludeTitleKeywords, [
    '巡检',
    'patrol',
    'heartbeat',
    'alpha',
    'beta'
  ])
  assert.equal(savedPayloads[0].sampleLimit, 50)
  assert.ok(view.find({ label: '工单分类' }))

  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
  await view.unmount()
})
