// Tests src/worker.ts with generic fixtures and mocked deps.
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { assert, mockHost, mountWorker, test } from 'orca/testing'
import type { OrcaWorkerApi } from 'orca/worker'
import type { InboxSettings, TicketsFile } from './protocol'
import { activateWithDeps, defaultPatrolScriptPath, defaultSettings, parseBotListOutput, normalizeSettings, type WorkerDeps } from './worker'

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
    execPatrol: async () => ({
      stdout: JSON.stringify({ ok: true, message: '巡检完成：暂无新工单' }),
      stderr: ''
    }),
    openPath: async () => {},
    copyToClipboard: async () => {},
    ...overrides
  }
}

test('parseBotListOutput parses both JSON and plain text formats', () => {
  const jsonOut = JSON.stringify({
    ok: true,
    result: {
      bots: [
        { name: 'BotAlpha', agent: 'claude', paused: false },
        { name: 'BotBeta', agent: 'antigravity', paused: false }
      ]
    }
  })
  assert.deepEqual(
    parseBotListOutput(jsonOut).map((b) => `${b.name}:${b.agent}`),
    ['BotAlpha:claude', 'BotBeta:antigravity']
  )

  const textOut = '"bot:BotAlpha" (claude)\n"bot:BotBeta" (antigravity)\n'
  assert.deepEqual(
    parseBotListOutput(textOut).map((b) => `${b.name}:${b.agent}`),
    ['BotAlpha:claude', 'BotBeta:antigravity']
  )
})

test('defaultSettings/normalizeSettings keep new patrol fields and clamp values', () => {
  const base = defaultSettings()
  assert.equal(base.sampleLimit, 50)
  assert.ok(defaultPatrolScriptPath().endsWith('/scripts/patrol.py'))

  const normalized = normalizeSettings({
    silenceMinutes: 15,
    activeWindowHours: 24,
    excludeTitleKeywords: ['巡检', ' patrol '],
    patrolAgent: ' claude ',
    sampleLimit: 10,
    patrolTimeoutSeconds: 90,
    magpieBin: ' /usr/local/bin/magpie '
  } as Partial<InboxSettings>)
  assert.equal(normalized.silenceMinutes, 15)
  assert.equal(normalized.activeWindowHours, 24)
  assert.deepEqual(normalized.excludeTitleKeywords, ['巡检', 'patrol'])
  assert.equal(normalized.patrolAgent, 'claude')
  assert.equal(normalized.sampleLimit, 10)
  assert.equal(normalized.patrolTimeoutSeconds, 90)
  assert.equal(normalized.magpieBin, '/usr/local/bin/magpie')

  const bad = normalizeSettings({ silenceMinutes: -1, sampleLimit: 0 } as Partial<InboxSettings>)
  assert.equal(bad.silenceMinutes, 20)
  assert.equal(bad.sampleLimit, 50)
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
    for (let i = 0; i < 6; i++) {
      const key = `session:session_${i}`
      tickets[key] = {
        key,
        source: 'orca',
        agent: 'codebuddy',
        bot: null,
        session_id: `session_${i}`,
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
    assert.equal(populatedRes.tickets.length, 6)
    assert.equal(populatedRes.tickets[0].key, 'session:session_5')
    assert.equal(populatedRes.tickets[5].key, 'session:session_0')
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

test('getSettings and saveSettings persist the new settings schema', async () => {
  await withTempDir(async (dir) => {
    const deps = makeTestDeps(dir)
    const worker = await mountWorker(
      { default: (orca: OrcaWorkerApi) => activateWithDeps(orca, deps) },
      { host: mockHost() }
    )

    const initial = await worker.request('inbox.getSettings')
    assert.equal(initial.silenceMinutes, 20)
    assert.equal(initial.sampleLimit, 50)

    const saved = await worker.request('inbox.saveSettings', {
      silenceMinutes: 15,
      activeWindowHours: 24,
      excludeTitleKeywords: ['巡检', 'patrol'],
      patrolAgent: 'claude',
      sampleLimit: 30,
      patrolTimeoutSeconds: 120,
      magpieBin: ''
    })
    assert.equal(saved.ok, true)
    assert.equal(saved.settings.patrolAgent, 'claude')
    assert.equal(saved.settings.sampleLimit, 30)

    const onDisk = JSON.parse(await readFile(deps.settingsPath, 'utf8')) as InboxSettings
    assert.equal(onDisk.activeWindowHours, 24)
    assert.equal(onDisk.patrolTimeoutSeconds, 120)
    await worker.deactivate()
  })
})

test('runScan delegates to patrol.py (manual) and surfaces its JSON result', async () => {
  await withTempDir(async (dir) => {
    const calls: Array<{ script: string; args: string[]; timeout: number }> = []
    const deps = makeTestDeps(dir, {
      execPatrol: async (script, args, timeout) => {
        calls.push({ script, args, timeout })
        return {
          stdout: JSON.stringify({
            ok: true,
            added: 2,
            updated: 1,
            candidates: 5,
            total: 3,
            message: '巡检完成：新增 2 条工单（候选 5 条）'
          }),
          stderr: ''
        }
      }
    })
    const worker = await mountWorker(
      { default: (orca: OrcaWorkerApi) => activateWithDeps(orca, deps) },
      { host: mockHost() }
    )

    const res = await worker.request('inbox.runScan')
    assert.equal(res.ok, true)
    assert.equal(res.added, 2)
    assert.equal(res.updated, 1)
    assert.equal(res.candidates, 5)
    assert.equal(res.total, 3)
    assert.equal(res.message, '巡检完成：新增 2 条工单（候选 5 条）')
    assert.equal(calls.length, 1)
    assert.equal(calls[0].script, defaultPatrolScriptPath())
    assert.deepEqual(calls[0].args, ['run', '--trigger', 'manual', '--json'])
    assert.ok(calls[0].timeout >= 60000)
    await worker.deactivate()
  })
})

test('runScan surfaces patrol failure JSON from a non-zero exit', async () => {
  await withTempDir(async (dir) => {
    const deps = makeTestDeps(dir, {
      execPatrol: async () => {
        const err = new Error('Command failed') as Error & { stdout?: string; stderr?: string }
        err.stdout = JSON.stringify({ ok: false, message: 'Orca 会话搜索未开启：请在 Orca 设置开启' })
        err.stderr = ''
        throw err
      }
    })
    const worker = await mountWorker(
      { default: (orca: OrcaWorkerApi) => activateWithDeps(orca, deps) },
      { host: mockHost() }
    )
    const res = await worker.request('inbox.runScan')
    assert.equal(res.ok, false)
    assert.equal(res.message, 'Orca 会话搜索未开启：请在 Orca 设置开启')
    await worker.deactivate()
  })
})

test('listAgents returns parsed agents from patrol.py agents', async () => {
  await withTempDir(async (dir) => {
    const deps = makeTestDeps(dir, {
      execPatrol: async () => ({
        stdout: JSON.stringify({
          ok: true,
          agents: [
            { id: 'claude', name: 'Claude', default: false, supported: true },
            { id: 'codebuddy', name: 'CodeBuddy', default: true, supported: true },
            { id: 'trae', name: 'Trae', default: false, supported: false }
          ]
        }),
        stderr: ''
      })
    })
    const worker = await mountWorker(
      { default: (orca: OrcaWorkerApi) => activateWithDeps(orca, deps) },
      { host: mockHost() }
    )
    const res = await worker.request('inbox.listAgents')
    assert.equal(res.ok, true)
    assert.equal(res.agents.length, 3)
    assert.equal(res.agents[1].id, 'codebuddy')
    assert.equal(res.agents[1].default, true)
    assert.equal(res.agents[2].supported, false)
    await worker.deactivate()
  })
})

test('deleteTicket removes a ticket from tickets.json and updateStatus changes status', async () => {
  await withTempDir(async (dir) => {
    const deps = makeTestDeps(dir)
    const tickets: TicketsFile['tickets'] = {
      'session:a': {
        key: 'session:a',
        source: 'orca',
        agent: 'claude',
        bot: null,
        title: '待办 A',
        summary: '摘要 A',
        reason: 'question',
        files: [],
        last_activity_at: 2000,
        silence_minutes: 30,
        status: 'pending'
      },
      'session:b': {
        key: 'session:b',
        source: 'magpie',
        agent: 'codex',
        bot: null,
        title: '待办 B',
        summary: '摘要 B',
        reason: 'file',
        files: [],
        last_activity_at: 1000,
        silence_minutes: 20,
        status: 'pending'
      }
    }
    await writeFile(deps.ticketsPath, JSON.stringify({ version: 1, updated_at: null, tickets }), 'utf8')

    const worker = await mountWorker(
      { default: (orca: OrcaWorkerApi) => activateWithDeps(orca, deps) },
      { host: mockHost() }
    )

    const upd = await worker.request('inbox.updateStatus', { key: 'session:b', status: 'done' })
    assert.equal(upd.ok, true)

    const del = await worker.request('inbox.deleteTicket', { key: 'session:a' })
    assert.equal(del.ok, true)

    const missing = await worker.request('inbox.deleteTicket', { key: 'session:missing' })
    assert.equal(missing.ok, false)

    const saved = JSON.parse(await readFile(deps.ticketsPath, 'utf8')) as TicketsFile
    assert.equal(saved.tickets['session:a'], undefined)
    assert.equal(saved.tickets['session:b'].status, 'done')
    await worker.deactivate()
  })
})
