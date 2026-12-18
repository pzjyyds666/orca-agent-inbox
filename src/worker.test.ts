// Tests src/worker.ts, src/scanner.ts, and src/mcpClient.ts with generic fixtures and mocked/local stdio.
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { assert, mockHost, mountWorker, test } from 'orca/testing'
import type { OrcaWorkerApi } from 'orca/worker'
import { listTools, scanMcpSource } from './mcpClient'
import type { InboxSettings, McpSourceConfig, TicketsFile } from './protocol'
import { extractFilePaths, scanOrcaNative } from './scanner'
import { activateWithDeps, defaultSettings, parseBotListOutput, type WorkerDeps } from './worker'

async function withTempDir(fn: (dir: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'orca-agent-inbox-test-'))
  try {
    await fn(dir)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

function makeTestDeps(dir: string, overrides: Partial<WorkerDeps> = {}): WorkerDeps {
  return {
    ticketsPath: path.join(dir, 'tickets.json'),
    settingsPath: path.join(dir, 'settings.json'),
    execOrca: async () => ({ stdout: '{}', stderr: '' }),
    openPath: async () => {},
    copyToClipboard: async () => {},
    scanOrcaNative: async () => [],
    scanMcp: async () => [],
    testMcp: async () => ({ ok: true, tools: ['search_sessions'], message: '连接成功，发现 1 个工具' }),
    ...overrides
  }
}

test('parseBotListOutput parses both JSON and plain text formats', () => {
  const jsonOut = JSON.stringify({
    ok: true,
    result: {
      bots: [
        { name: 'BotAlpha', agent: 'claude', paused: false },
        { name: 'BotBeta', agent: 'antigravity', paused: false },
        { name: 'BotGamma', agent: 'codebuddy', paused: false }
      ]
    }
  })
  assert.deepEqual(
    parseBotListOutput(jsonOut).map((b) => `${b.name}:${b.agent}`),
    ['BotAlpha:claude', 'BotBeta:antigravity', 'BotGamma:codebuddy']
  )

  const textOut = [
    '"bot:BotAlpha" (claude)  id address: bot:1',
    'bot:BotBeta (antigravity)  id address: bot:2',
    '"bot:BotGamma" (opencode)  id address: bot:3'
  ].join('\n')
  assert.deepEqual(
    parseBotListOutput(textOut).map((b) => `${b.name}:${b.agent}`),
    ['BotAlpha:claude', 'BotBeta:antigravity', 'BotGamma:opencode']
  )
})

test('extractFilePaths dynamically matches homeDir, tilde, and file:// URLs', () => {
  const fakeHome = '/home/tester'
  const text = [
    '报告已生成：file:///workspace/demo/report.md，',
    '草稿在 ~/docs/draft.md。',
    '日志位于 /home/tester/logs/run.log。'
  ].join(' ')
  const files = extractFilePaths(text, fakeHome)
  assert.deepEqual(files, [
    '/workspace/demo/report.md',
    '~/docs/draft.md',
    '/home/tester/logs/run.log'
  ])
})

test('scanOrcaNative scans bot chats and non-bot idle worktree sessions with filters', async () => {
  const nowMs = 1_700_000_000_000
  const fakeHome = '/home/tester'
  const settings: InboxSettings = {
    ...defaultSettings(),
    silenceMinutes: 20,
    activeWindowHours: 48,
    excludeTitleKeywords: ['patrol', 'heartbeat']
  }

  const execOrca: WorkerDeps['execOrca'] = async (args) => {
    if (args[0] === 'bot' && args[1] === 'list') {
      return {
        stdout: JSON.stringify({
          result: { bots: [{ name: 'BotAlpha', agent: 'claude' }] }
        }),
        stderr: ''
      }
    }
    if (args[0] === 'bot' && args[1] === 'chats') {
      return {
        stdout: JSON.stringify({
          result: {
            chats: [
              {
                id: 'c_match',
                title: '周报审阅',
                lastActivityAt: nowMs - 30 * 60_000,
                lastAsked: '请生成周报',
                lastSaid: '已生成报告 ~/reports/weekly.md，请确认是否发送？',
                closed: false
              },
              {
                id: 'c_excluded',
                title: 'Daily Patrol Job',
                lastActivityAt: nowMs - 40 * 60_000,
                lastSaid: '是否继续？',
                closed: false
              },
              {
                id: 'c_too_recent',
                title: '刚发的会话',
                lastActivityAt: nowMs - 5 * 60_000,
                lastSaid: '是否继续？',
                closed: false
              },
              {
                id: 'c_too_old',
                title: '三天前的会话',
                lastActivityAt: nowMs - 72 * 3600_000,
                lastSaid: '是否继续？',
                closed: false
              }
            ]
          }
        }),
        stderr: ''
      }
    }
    if (args[0] === 'worktree' && args[1] === 'ps') {
      return {
        stdout: JSON.stringify({
          result: {
            worktrees: [
              {
                worktreeId: 'wt-bot-home',
                repo: 'Bots',
                path: '/home/tester/.orca/bots/alpha',
                bot: 'BotAlpha',
                botHome: true,
                agents: [
                  {
                    orcaSessionId: 'skip-bot-agent',
                    state: 'idle',
                    updatedAt: nowMs - 30 * 60_000,
                    lastAssistantMessage: '请确认？'
                  }
                ]
              },
              {
                worktreeId: 'wt-demo',
                repo: 'demo-repo',
                path: '/workspace/demo',
                displayName: 'feat/inbox',
                agents: [
                  {
                    orcaSessionId: 'sess-idle-1',
                    state: 'idle',
                    taskTitle: '重构测试确认',
                    updatedAt: nowMs - 25 * 60_000,
                    lastAssistantMessage: '测试报告已保存 /home/tester/out/test.md，是否合并？'
                  },
                  {
                    orcaSessionId: 'sess-working-2',
                    state: 'working',
                    taskTitle: '正在运行中',
                    updatedAt: nowMs - 25 * 60_000,
                    lastAssistantMessage: '是否继续？'
                  }
                ]
              }
            ]
          }
        }),
        stderr: ''
      }
    }
    return { stdout: '{}', stderr: '' }
  }

  const candidates = await scanOrcaNative(execOrca, settings, nowMs, fakeHome)
  assert.equal(candidates.length, 2)

  const botCandidate = candidates.find((c) => c.key === 'bot_chat:BotAlpha:c_match')
  assert.ok(botCandidate)
  assert.equal(botCandidate?.source, 'bot_chat')
  assert.equal(botCandidate?.reason, 'file_and_question')
  assert.deepEqual(botCandidate?.files, ['~/reports/weekly.md'])
  assert.equal(botCandidate?.silence_minutes, 30)

  const wtCandidate = candidates.find((c) => c.key === 'worktree:wt-demo:sess-idle-1')
  assert.ok(wtCandidate)
  assert.equal(wtCandidate?.source, 'worktree')
  assert.equal(wtCandidate?.workspace_path, '/workspace/demo')
  assert.deepEqual(wtCandidate?.files, ['/home/tester/out/test.md'])
})

test('mcpClient performs stdio JSON-RPC handshake, lists tools, and normalizes search_sessions', async () => {
  const mockServerScript = `
    const readline = require('node:readline');
    const rl = readline.createInterface({ input: process.stdin });
    rl.on('line', (line) => {
      if (!line.trim()) return;
      const msg = JSON.parse(line);
      if (msg.method === 'initialize') {
        process.stdout.write(JSON.stringify({
          jsonrpc: '2.0',
          id: msg.id,
          result: { protocolVersion: '2024-11-05', capabilities: {}, serverInfo: { name: 'mock-mcp', version: '1.0.0' } }
        }) + '\\n');
      } else if (msg.method === 'tools/list') {
        process.stdout.write(JSON.stringify({
          jsonrpc: '2.0',
          id: msg.id,
          result: { tools: [{ name: 'search_sessions' }, { name: 'read_session' }] }
        }) + '\\n');
      } else if (msg.method === 'tools/call') {
        process.stdout.write(JSON.stringify({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            content: [{
              type: 'text',
              text: JSON.stringify({
                sessions: [
                  {
                    session_id: 'ext-1',
                    title: '外部构建待确认',
                    summary: '构建产物 ~/dist/app.zip 已生成，请确认发布？',
                    last_activity_at: 1700000000000
                  },
                  {
                    session_id: 'ext-2',
                    title: 'Heartbeat Check',
                    summary: 'ignored by keyword'
                  }
                ]
              })
            }]
          }
        }) + '\\n');
      }
    });
  `

  const config: McpSourceConfig = {
    enabled: true,
    command: process.execPath,
    args: ['-e', mockServerScript],
    searchToolName: 'search_sessions',
    searchQuery: 'session',
    limit: 10
  }

  const tools = await listTools(config, 5000)
  assert.deepEqual(tools, ['search_sessions', 'read_session'])

  const settings: InboxSettings = {
    ...defaultSettings(),
    sourceMode: 'mcp',
    excludeTitleKeywords: ['heartbeat'],
    mcp: config
  }
  const items = await scanMcpSource(config, settings, 5000, 1700001800000)
  assert.equal(items.length, 1)
  assert.equal(items[0].key, 'mcp:ext-1')
  assert.equal(items[0].source, 'external')
  assert.deepEqual(items[0].files, ['~/dist/app.zip'])
  assert.equal(items[0].silence_minutes, 30)
})

test('listTickets handles missing file and sorts all tickets descending by last_activity_at', async () => {
  await withTempDir(async (dir) => {
    const ticketsPath = path.join(dir, 'nested', 'tickets.json')
    const deps = makeTestDeps(dir, {
      ticketsPath,
      execOrca: async () => ({
        stdout: JSON.stringify({ result: { bots: [{ name: 'BotAlpha', agent: 'claude' }] } }),
        stderr: ''
      })
    })

    const worker = await mountWorker(
      { default: (orca: OrcaWorkerApi) => activateWithDeps(orca, deps) },
      { host: mockHost() }
    )

    const emptyRes = await worker.request('inbox.listTickets')
    assert.deepEqual(emptyRes.tickets, [])
    assert.deepEqual(emptyRes.bots, [{ name: 'BotAlpha', agent: 'claude', paused: undefined, specialty: undefined }])

    const tickets: TicketsFile['tickets'] = {}
    for (let i = 0; i < 12; i++) {
      const key = `bot_chat:BotAlpha:chat_${i}`
      tickets[key] = {
        key,
        source: 'bot_chat',
        bot: 'BotAlpha',
        chat_id: `chat_${i}`,
        title: `工单 ${i}`,
        summary: `摘要 ${i}`,
        reason: 'question',
        files: [],
        last_activity_at: 1000 + i * 100,
        silence_minutes: 30 - i,
        status: i % 3 === 0 ? 'done' : 'pending'
      }
    }
    await mkdir(path.dirname(ticketsPath), { recursive: true })
    await writeFile(ticketsPath, JSON.stringify({ version: 1, updated_at: null, tickets }), 'utf8')

    const populatedRes = await worker.request('inbox.listTickets')
    assert.equal(populatedRes.tickets.length, 12)
    assert.equal(populatedRes.tickets[0].key, 'bot_chat:BotAlpha:chat_11')
    assert.equal(populatedRes.tickets[11].key, 'bot_chat:BotAlpha:chat_0')
    await worker.deactivate()
  })
})

test('openFile opens existing file and falls back to parent directory when truncated', async () => {
  await withTempDir(async (dir) => {
    const existingFile = path.join(dir, 'report.md')
    await writeFile(existingFile, '# Report', 'utf8')
    const opened: string[] = []

    const deps = makeTestDeps(dir, {
      openPath: async (p) => {
        opened.push(p)
      }
    })

    const worker = await mountWorker(
      { default: (orca: OrcaWorkerApi) => activateWithDeps(orca, deps) },
      { host: mockHost() }
    )

    const okRes = await worker.request('inbox.openFile', { path: existingFile })
    assert.equal(okRes.ok, true)
    assert.equal(okRes.openedPath, existingFile)
    assert.equal(okRes.fallback, undefined)

    const fallbackRes = await worker.request('inbox.openFile', {
      path: path.join(dir, 'truncat')
    })
    assert.equal(fallbackRes.ok, true)
    assert.equal(fallbackRes.fallback, 'parent_dir')
    assert.equal(fallbackRes.openedPath, dir)

    const missingRes = await worker.request('inbox.openFile', {
      path: path.join(dir, 'nope', 'missing.md')
    })
    assert.equal(missingRes.ok, false)
    assert.deepEqual(opened, [existingFile, dir])
    await worker.deactivate()
  })
})

test('getSettings, saveSettings, testMcp, and runScan work across native and mcp modes', async () => {
  await withTempDir(async (dir) => {
    const deps = makeTestDeps(dir, {
      scanOrcaNative: async () => [
        {
          key: 'bot_chat:BotAlpha:n1',
          source: 'bot_chat',
          bot: 'BotAlpha',
          chat_id: 'n1',
          title: '原生工单',
          summary: '原生扫描发现待处理项',
          files: ['/workspace/demo/native.md'],
          last_activity_at: 5000,
          silence_minutes: 25
        }
      ],
      scanMcp: async () => [
        {
          key: 'mcp:m1',
          source: 'external',
          bot: null,
          session_id: 'm1',
          title: 'MCP 工单',
          summary: 'MCP 扫描发现待处理项',
          files: ['/workspace/demo/mcp.md'],
          last_activity_at: 6000,
          silence_minutes: 30
        }
      ],
      testMcp: async (cfg) => ({
        ok: Boolean(cfg.command),
        tools: cfg.command ? ['search_sessions'] : [],
        message: cfg.command ? '连接成功，发现 1 个工具' : 'MCP 启动命令不能为空'
      })
    })

    const worker = await mountWorker(
      { default: (orca: OrcaWorkerApi) => activateWithDeps(orca, deps) },
      { host: mockHost() }
    )

    // Default settings
    const initialSettings = await worker.request('inbox.getSettings')
    assert.equal(initialSettings.sourceMode, 'orca_native')
    assert.equal(initialSettings.mcp.command, '')

    // Save 'both' mode with mcp command
    const saved = await worker.request('inbox.saveSettings', {
      ...initialSettings,
      sourceMode: 'both',
      silenceMinutes: 15,
      mcp: {
        ...initialSettings.mcp,
        enabled: true,
        command: '/usr/local/bin/mock-mcp'
      }
    })
    assert.equal(saved.ok, true)
    assert.equal(saved.settings.sourceMode, 'both')

    const reloaded = await worker.request('inbox.getSettings')
    assert.equal(reloaded.silenceMinutes, 15)
    assert.equal(reloaded.mcp.command, '/usr/local/bin/mock-mcp')

    const testRes = await worker.request('inbox.testMcp', reloaded.mcp)
    assert.equal(testRes.ok, true)
    assert.deepEqual(testRes.tools, ['search_sessions'])

    const scanRes = await worker.request('inbox.runScan')
    assert.equal(scanRes.ok, true)
    assert.equal(scanRes.added, 2)
    assert.equal(scanRes.total, 2)

    const list = await worker.request('inbox.listTickets')
    assert.equal(list.tickets[0].key, 'mcp:m1')
    assert.equal(list.tickets[1].key, 'bot_chat:BotAlpha:n1')
    await worker.deactivate()
  })
})

test('sendReply, updateStatus, and runScan deduplicate tickets and emit inbox.changed', async () => {
  await withTempDir(async (dir) => {
    const ticketsPath = path.join(dir, 'tickets.json')
    const orcaCalls: string[][] = []
    const copied: string[] = []

    const seed: TicketsFile = {
      version: 1,
      updated_at: null,
      tickets: {
        'bot_chat:BotAlpha:c1': {
          key: 'bot_chat:BotAlpha:c1',
          source: 'bot_chat',
          bot: 'BotAlpha',
          chat_id: 'c1',
          title: '日报待确认',
          summary: '请确认今日日报',
          reason: 'file_and_question',
          files: ['/workspace/demo/daily.md'],
          last_activity_at: 2000,
          silence_minutes: 45,
          status: 'pending'
        },
        'worktree:wt1': {
          key: 'worktree:wt1',
          source: 'worktree',
          bot: null,
          workspace_path: '/workspace/demo',
          title: '重构待确认',
          summary: '是否继续合并？',
          reason: 'question',
          files: [],
          last_activity_at: 1500,
          silence_minutes: 25,
          status: 'pending'
        }
      }
    }
    await writeFile(ticketsPath, JSON.stringify(seed), 'utf8')

    const deps = makeTestDeps(dir, {
      ticketsPath,
      execOrca: async (args) => {
        orcaCalls.push(args)
        return { stdout: '{}', stderr: '' }
      },
      copyToClipboard: async (text) => {
        copied.push(text)
      },
      scanOrcaNative: async () => [
        {
          key: 'bot_chat:BotAlpha:c1',
          source: 'bot_chat',
          bot: 'BotAlpha',
          title: '日报待确认',
          last_activity_at: 3000,
          silence_minutes: 10
        },
        {
          key: 'bot_chat:BotBeta:c2',
          source: 'bot_chat',
          bot: 'BotBeta',
          chat_id: 'c2',
          title: '新巡检工单',
          summary: '请审阅新方案',
          files: ['/workspace/demo/plan.md'],
          last_activity_at: 4000,
          silence_minutes: 22
        }
      ]
    })

    const worker = await mountWorker(
      { default: (orca: OrcaWorkerApi) => activateWithDeps(orca, deps) },
      { host: mockHost() }
    )

    // 1. Original bot_chat reply
    const reply1 = await worker.request('inbox.sendReply', {
      key: 'bot_chat:BotAlpha:c1',
      targetBot: '__original__',
      replyText: '确认发布'
    })
    assert.equal(reply1.ok, true)
    assert.equal(reply1.mode, 'bot_chat')
    assert.equal(reply1.ticket?.status, 'done')
    assert.deepEqual(orcaCalls[0], [
      'orchestration',
      'send',
      '--to',
      'bot:BotAlpha',
      '--chat',
      'c1',
      '--type',
      'handoff',
      '--subject',
      '主人回复工单: 日报待确认',
      '--body',
      '确认发布'
    ])

    // 2. Worktree reply with specific targetBot handoff
    const reply2 = await worker.request('inbox.sendReply', {
      key: 'worktree:wt1',
      targetBot: 'BotBeta',
      replyText: '请安排审核'
    })
    assert.equal(reply2.ok, true)
    assert.equal(reply2.mode, 'handoff')
    assert.equal(orcaCalls[1][3], 'bot:BotBeta')
    assert.equal(orcaCalls[1][5], 'handoff')

    // 3. Update status to snoozed then pending, then test clipboard fallback
    const upd1 = await worker.request('inbox.updateStatus', {
      key: 'worktree:wt1',
      status: 'snoozed'
    })
    assert.equal(upd1.ticket?.status, 'snoozed')
    const upd2 = await worker.request('inbox.updateStatus', {
      key: 'worktree:wt1',
      status: 'pending'
    })
    assert.equal(upd2.ticket?.status, 'pending')

    const replyClip = await worker.request('inbox.sendReply', {
      key: 'worktree:wt1',
      targetBot: '__original__',
      replyText: '继续执行'
    })
    assert.equal(replyClip.mode, 'clipboard')
    assert.deepEqual(copied, ['继续执行'])

    // 4. Scan deduplicates existing done ticket and adds new pending ticket
    const scanRes = await worker.request('inbox.runScan')
    assert.equal(scanRes.ok, true)
    assert.equal(scanRes.added, 1)
    assert.equal(scanRes.total, 3)

    const finalList = await worker.request('inbox.listTickets')
    assert.equal(finalList.tickets[0].key, 'bot_chat:BotBeta:c2')
    const doneTicket = finalList.tickets.find((t) => t.key === 'bot_chat:BotAlpha:c1')
    assert.equal(doneTicket?.status, 'done')
    assert.ok(worker.posts.some((p) => p.event === 'inbox.changed'))
    await worker.deactivate()
  })
})
