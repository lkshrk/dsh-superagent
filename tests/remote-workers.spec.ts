/** A deployment whose Sessions run their tools in remote sandboxes (`remoteWorkers`), such as under dsh-yawn. */
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { latestAssignment, type Ticket, type Trigger } from '../src/core/index.ts'
import { format } from 'node:util'
import type { ToolRuntime } from '@deepseek-ai/dsh-tools'
import { feishu, startRuntime, toolDefinition, type Host } from './fixtures/host.ts'
import { testDeployment } from './fixtures/deployment.ts'
import { commentTrigger } from '../src/sources/github-trigger.ts'
import { observePull, pullRepository, ticketRepository } from '../src/sources/github-pull.ts'
import { workingDirectory } from '../src/app/execution-environment.ts'
import { ticketDetails } from '../src/app/cards.ts'
import { ticketSummary } from '../src/app/views/records.ts'
import type { Deployment } from '../src/deployment.ts'
import { report } from '../src/app/report.ts'

let h: Host | undefined
afterEach(async () => { await h?.stop(); h = undefined })

it('reports an operator line to the plugin logger and to stderr, which reaches dsh-yawn\'s container log', () => {
  const lines: string[] = []
  const write = vi.spyOn(process.stderr, 'write').mockImplementation(chunk => { lines.push(String(chunk)); return true })
  const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() }
  try {
    report({ logger } as never, 'warn', 'dsh-superagent could not release a skill scope: %s', 'Error: gone')
    report({ logger } as never, 'error', 'dsh-superagent restart failed: %s', 'Error: busy')
  } finally { write.mockRestore() }
  expect(logger.warn).toHaveBeenCalledWith('dsh-superagent could not release a skill scope: %s', 'Error: gone')
  expect(logger.error).toHaveBeenCalledWith('dsh-superagent restart failed: %s', 'Error: busy')
  expect(lines).toEqual(['dsh-superagent could not release a skill scope: Error: gone\n', 'dsh-superagent restart failed: Error: busy\n'])
})

it('checks setup on this host, leaves the process environment alone, and runs without DSH\'s permission presets', async () => {
  const before = { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: process.env.GIT_CONFIG_GLOBAL, GH_TOKEN: process.env.GH_TOKEN }
  h = await startRuntime(undefined, { machine: { remoteWorkers: true }, without: ['permissionPresets'] })
  expect(h.runtime.configured()).toBe(true)
  expect(h.runtime.setupProblem).toBeUndefined()
  expect(h.subprocess.spawn).not.toHaveBeenCalled()
  expect({ PATH: process.env.PATH, GIT_CONFIG_GLOBAL: process.env.GIT_CONFIG_GLOBAL, GH_TOKEN: process.env.GH_TOKEN }).toEqual(before)
  expect(h.agents.has(h.runtime.masterId)).toBe(true)
})

it('starts a worker in its ticket directory without running the prepare command', async () => {
  h = await startRuntime(undefined, { machine: { remoteWorkers: true }, without: ['permissionPresets'] })
  const settings = h.runtime.store.settings()
  h.runtime.store.saveSettings({ ...settings, executor: { ...settings.executor, prepare: 'git -C /srv/widgets worktree add "$DSH_SUPERAGENT_DIR"' } })
  const trigger = feishu('1', '@bot 修一下回归')
  h.runtime.receive(trigger)
  await h.runtime.idle()
  await h.route({ kind: 'accept', trigger_id: trigger.id, title: 'fix', worktree_name: 'fix-regression', acknowledgement: '收到。' })
  await h.runtime.idle()
  const ticket = h.runtime.store.tickets.list()[0]!
  expect(latestAssignment(ticket)?.state).toBe('running')
  expect(existsSync(ticket.execution!.directory)).toBe(true)
  expect(h.agents.has(`worker-${ticket.id}`)).toBe(true)
  expect(h.subprocess.spawn).not.toHaveBeenCalled()
})

describe('repository Workspaces', () => {
  const anchors = mkdtempSync(join(tmpdir(), 'anchors-'))
  afterAll(() => { rmSync(anchors, { recursive: true, force: true }) })
  /** dsh-yawn's sandbox manager: one anchor directory per repository URL. */
  const sandboxManager = (fail = false) => ({ createRepositoryWorkspace: vi.fn(async (url: string) => {
    if (fail) throw new Error('repository workspaces require the dsh Web profile')
    const anchor = join(anchors, url.replace(/\W+/g, '-'))
    mkdirSync(anchor, { recursive: true })
    return anchor
  }) })
  const accept = async (host: Host, id: string, fields: Record<string, unknown> = {}) => {
    const trigger = feishu(id, '@bot 修一下回归')
    host.runtime.receive(trigger)
    await host.runtime.idle()
    await host.route({ kind: 'accept', trigger_id: trigger.id, title: 'fix', worktree_name: `fix-${id}`, acknowledgement: '收到。', ...fields })
    await host.runtime.idle()
    return host.runtime.store.tickets.list().find(ticket => ticket.origin.triggerId === trigger.id)!
  }
  const variable = (host: Host, ticket: Ticket, key: string) => host.runtime.ticketEnvironment(ticket).find(item => item.key === key)?.value

  it('starts each new worker in the Workspace of its ticket\'s repository, which the tickets of that repository share', async () => {
    const manager = sandboxManager()
    h = await startRuntime(undefined, { machine: { remoteWorkers: true, repositoryWorkspaces: true }, without: ['permissionPresets'],
      services: { sandboxManager: manager }, repositories: ['other/tools'] })
    const tools = await accept(h, '1', { repository: 'Other/Tools' })
    const primary = await accept(h, '2')
    const again = await accept(h, '3', { repository: 'other/tools' })
    expect(manager.createRepositoryWorkspace.mock.calls).toEqual([['https://github.com/other/tools'], ['https://github.com/acme/widgets'], ['https://github.com/other/tools']])
    expect(tools.execution).toMatchObject({ repository: 'other/tools', workspace: join(anchors, 'https-github-com-other-tools'), directory: expect.stringMatching(/\/work\/fix-1-/) })
    expect(again.execution!.workspace).toBe(tools.execution!.workspace)
    // A ticket of the primary records no repository, so it follows the primary whatever it is named.
    expect(primary.execution).not.toHaveProperty('repository')
    expect(primary.execution!.workspace).toBe(join(anchors, 'https-github-com-acme-widgets'))
    const workspaces = h.controller.create.mock.calls.map(([request]) => request as { sessionId: string; workspaceId?: string })
    expect(workspaces.find(request => request.sessionId === `worker-${tools.id}`)?.workspaceId).toBe(tools.execution!.workspace)
    expect(variable(h, tools, 'DSH_SUPERAGENT_GITHUB_REPOSITORY')).toBe('other/tools')
    expect(variable(h, tools, 'DSH_SUPERAGENT_DIR')).toBe(tools.execution!.workspace)
    expect(variable(h, primary, 'DSH_SUPERAGENT_GITHUB_REPOSITORY')).toBe('acme/widgets')
    expect(ticketDetails(tools, [], [], false, h.runtime.machine).directory).toBe(tools.execution!.workspace)
    expect(ticketSummary(tools, h.runtime.machine).directory).toBe(tools.execution!.workspace)
    expect(ticketSummary(tools).directory).toBe(tools.execution!.directory)
    // Switched off, the ticket's own directory is its directory again.
    expect(workingDirectory(tools.execution, { remoteWorkers: true, repositoryWorkspaces: false })).toBe(tools.execution!.directory)
    expect(workingDirectory(tools.execution, { remoteWorkers: false, repositoryWorkspaces: true })).toBe(tools.execution!.directory)
    await expect(accept(h, '4', { repository: 'someone/else' })).rejects.toThrow('someone/else is not a repository of the GitHub Source')
  })
  const failure = (host: Host, ticket: Ticket) => host.runtime.store.tickets.get(ticket.id)!.assignments.at(-1)?.report
  const machineOf = (host: Host) => host.runtime.machine as { repositoryWorkspaces: boolean }
  it('keeps the ticket\'s own directory when repository Workspaces are off, and fails a launch that cannot have its Workspace', async () => {
    const manager = sandboxManager()
    h = await startRuntime(undefined, { machine: { remoteWorkers: true }, without: ['permissionPresets'], services: { sandboxManager: manager }, repositories: ['other/tools'] })
    const off = await accept(h, '1', { repository: 'other/tools' })
    expect(off.execution).toMatchObject({ repository: 'other/tools', directory: expect.stringMatching(/\/work\/fix-1-/) })
    expect(manager.createRepositoryWorkspace).not.toHaveBeenCalled()
    // A Session that started before the flag was switched on keeps its directory and sandbox.
    machineOf(h).repositoryWorkspaces = true
    await h.runTool(`worker-${off.id}`, 'orchestrator_report', { state: 'failed', summary: 'offline' })
    await h.runtime.engine.retryTicket(off.id)
    await h.runtime.idle()
    expect(manager.createRepositoryWorkspace).not.toHaveBeenCalled()
    expect(h.runtime.store.tickets.get(off.id)!.execution).toEqual(off.execution)
    await h.stop()
    h = await startRuntime(undefined, { machine: { remoteWorkers: true, repositoryWorkspaces: true }, without: ['permissionPresets'] })
    const none = await accept(h, '1')
    await h.runtime.idle()
    expect(failure(h, none)).toMatchObject({ state: 'failed', summary: expect.stringContaining('this host has no dsh-yawn sandbox manager') })
    expect(h.agents.has(`worker-${none.id}`)).toBe(false)
    await h.stop()
    h = await startRuntime(undefined, { machine: { remoteWorkers: true, repositoryWorkspaces: true }, without: ['permissionPresets'], services: { sandboxManager: sandboxManager(true) } })
    const failed = await accept(h, '1')
    await h.runtime.idle()
    expect(failure(h, failed)).toMatchObject({ state: 'failed',
      summary: expect.stringContaining('The dsh-yawn Workspace of https://github.com/acme/widgets could not be created: repository workspaces require the dsh Web profile') })
    expect(h.agents.has(`worker-${failed.id}`)).toBe(false)
  })
  it('creates one Workspace for launches of one repository at once, and leaves a passing network error to the launch\'s retry', async () => {
    let release!: () => void
    const held = new Promise<void>(resolve => { release = resolve })
    const calls: string[] = []
    let refusals = 1
    const manager = { createRepositoryWorkspace: vi.fn(async (url: string) => {
      calls.push(url)
      await held
      if (refusals-- > 0) throw new Error('connect ECONNRESET 10.0.0.1:443')
      const anchor = join(anchors, url.replace(/\W+/g, '-'))
      mkdirSync(anchor, { recursive: true })
      return anchor
    }) }
    h = await startRuntime(undefined, { machine: { remoteWorkers: true, repositoryWorkspaces: true }, without: ['permissionPresets'], services: { sandboxManager: manager } })
    const triggers = [feishu('1', '@bot 修一下回归'), feishu('2', '@bot 修一下标题')]
    for (const trigger of triggers) h.runtime.receive(trigger)
    await h.runtime.idle()
    await h.runTool(h.runtime.masterId, 'orchestrator_route', { decisions: triggers.map((trigger, i) =>
      ({ kind: 'accept', trigger_id: trigger.id, title: 'fix', worktree_name: `fix-${i}`, acknowledgement: '收到。' })) })
    await vi.waitFor(() => expect(calls).toHaveLength(1))
    release()
    await vi.waitFor(() => expect(h!.runtime.store.tickets.list().every(ticket => ticket.assignments.at(-1)?.state === 'pending')).toBe(true))
    // Both launches waited for the one creation, which a reset connection failed; neither ticket failed for it.
    expect(calls).toHaveLength(1)
    expect(h.runtime.store.tickets.list().map(ticket => ticket.assignments.at(-1)?.report)).toEqual([undefined, undefined])
  })
  it('moves tickets that recorded the primary, or a shared Workspace as their directory, to the form tickets have now', async () => {
    const ticket = (id: string, execution: Record<string, unknown>) => ({ id, title: id, decisionId: `d-${id}`, channels: [], assignments: [], inputs: [], undelivered: [],
      mandate: { strength: 'explicit', policyVersion: '', basis: { via: 'listed' }, actor: { source: 'github', id: 'alice' }, scope: '' },
      createdAt: '', updatedAt: '', origin: { triggerId: `source-${id}`, triggerIds: [] }, execution: { name: id, assignment: '', ...execution } }) as unknown as Ticket
    h = await startRuntime(store => {
      store.tickets.save(ticket('t1', { directory: '/anchors/widgets', repository: 'ACME/widgets', shared: true }))
      store.tickets.save(ticket('t2', { directory: '/anchors/tools', repository: 'other/tools', shared: true }))
      store.tickets.save(ticket('t3', { directory: '/w/t3' }))
    }, { machine: { remoteWorkers: true, repositoryWorkspaces: true }, without: ['permissionPresets'], repositories: ['other/tools'] })
    const work = join(h.directory, 'work')
    expect(['t1', 't2', 't3'].map(id => h!.runtime.store.tickets.get(id)!.execution)).toEqual([
      { name: 't1', assignment: '', directory: join(work, 't1'), workspace: '/anchors/widgets' },
      { name: 't2', assignment: '', directory: join(work, 't2'), workspace: '/anchors/tools', repository: 'other/tools' },
      { name: 't3', assignment: '', directory: '/w/t3' }])
  })
  it('moves a Thread that tickets of one other repository followed by a bare number the primary lacks to that repository, and leaves any other alone', async () => {
    const ticket = (id: string, repository?: string) => ({ id, title: id, decisionId: `d-${id}`, channels: [], assignments: [], inputs: [], undelivered: [],
      mandate: { strength: 'explicit', policyVersion: '', basis: { via: 'listed' }, actor: { source: 'github', id: 'alice' }, scope: '' },
      createdAt: '', updatedAt: '', origin: { triggerId: `source-${id}`, triggerIds: [] },
      execution: { name: id, assignment: '', directory: `/w/${id}`, ...repository ? { repository } : {} } }) as unknown as Ticket
    const missing = { pollError: 'Error: gh: Not Found (HTTP 404)', pollFailedAt: '2026-09-09T00:00:00.000Z' }
    const thread = (id: string, subscriptions: string[], fields: Record<string, unknown> = {}) => ({ key: `github:${id}`, ref: { source: 'github', id },
      createdAt: '2026-09-08T00:00:00.000Z', subscriptions, context: subscriptions, correlated: [], pending: [], meta: missing, ...fields })
    h = await startRuntime(store => {
      for (const [id, repository] of [['t1', 'other/tools'], ['t2', 'Other/Tools'], ['t3', undefined]] as const) store.tickets.save(ticket(id, repository))
      store.threads.save(thread('333', ['t1', 't2']))
      store.threads.save(thread('other/tools#334', ['t2'], { context: undefined, meta: { number: 334, isPr: true, title: 'Fix' } }))
      store.threads.save(thread('334', ['t1', 't2']))
      store.threads.save(thread('40', ['t3']))
      store.threads.save(thread('41', ['t1', 't3']))
      store.threads.save(thread('42', ['t1'], { context: undefined }))
      store.threads.save(thread('43', ['t1'], { meta: { ...missing, pollError: 'Error: gh: Bad Gateway (HTTP 502)' } }))
      store.threads.save(thread('44', ['t1'], { meta: { ...missing, number: 44, isPr: false, title: 'Gone' } }))
      store.threads.save(thread('45', ['t1'], { lastAt: '2026-09-08T01:00:00.000Z' }))
    }, { repositories: ['other/tools'] })
    const { threads } = h.runtime.store
    expect(threads.list().filter(item => item.ref.source === 'github').map(item => item.key).sort())
      .toEqual(['github:40', 'github:41', 'github:42', 'github:43', 'github:44', 'github:45', 'github:other/tools#333', 'github:other/tools#334'])
    expect(threads.get('github:other/tools#333')).toEqual({ key: 'github:other/tools#333', ref: { source: 'github', id: 'other/tools#333' },
      createdAt: '2026-09-08T00:00:00.000Z', subscriptions: ['t1', 't2'], context: ['t1', 't2'], correlated: [], pending: [], meta: {} })
    // A ticket the repository's Thread already reaches keeps the Subscription it has there.
    expect(threads.get('github:other/tools#334')).toMatchObject({ subscriptions: ['t2', 't1'], context: ['t1'], meta: { number: 334, isPr: true, title: 'Fix' } })
  })
  it('works where a GitHub Trigger came from, and fails a launch of a ticket whose repository was taken off the list', async () => {
    h = await startRuntime(undefined, { machine: { remoteWorkers: true }, without: ['permissionPresets'], repositories: ['other/tools'] })
    const comment = (id: number, repository?: string) => commentTrigger({ id, body: '@agent-bot fix the margin', user: { login: 'alice', type: 'User' },
      created_at: '2026-09-09T00:00:00Z', html_url: `https://github.com/${repository ?? 'acme/widgets'}/issues/${id}#issuecomment-${id}` },
    { number: id, isPr: false, repository }, 'conversation', 'agent-bot')
    for (const trigger of [comment(7), comment(8, 'other/tools')]) h.runtime.receive(trigger)
    await h.runtime.idle()
    await expect(h.route({ kind: 'accept', trigger_id: comment(7).id, title: 'fix', worktree_name: 'fix-margin', acknowledgement: 'On it.', repository: 'other/tools' }))
      .rejects.toThrow('The trigger comes from acme/widgets, so its ticket works there')
    await h.route({ kind: 'accept', trigger_id: comment(7).id, title: 'fix', worktree_name: 'fix-margin', acknowledgement: 'On it.', repository: 'ACME/widgets' })
    await h.route({ kind: 'accept', trigger_id: comment(8, 'other/tools').id, title: 'fix', worktree_name: 'fix-tools', acknowledgement: 'On it.' })
    await h.runtime.idle()
    const [primary, tools] = ['fix-margin', 'fix-tools'].map(name => h!.runtime.store.tickets.list().find(ticket => ticket.execution?.name.startsWith(name))!)
    expect(primary!.execution).not.toHaveProperty('repository')
    expect(tools!.execution!.repository).toBe('other/tools')
    const setup = (h.runtime as unknown as { setup: { deployment: Deployment } }).setup
    // The primary renamed, or another primary configured: the primary's tickets go on there, and bind its PRs.
    const renamed = testDeployment({ repository: 'acme/renamed', repositories: ['acme/renamed', 'other/tools'] })
    const deployment = vi.spyOn(setup, 'deployment', 'get').mockReturnValue(renamed)
    await h.runTool(`worker-${primary!.id}`, 'orchestrator_report', { state: 'failed', summary: 'offline' })
    await h.runtime.engine.retryTicket(primary!.id)
    await h.runtime.idle()
    expect(h.runtime.store.tickets.get(primary!.id)!.assignments.at(-1)?.state).toBe('running')
    expect(pullRepository(renamed, ticketRepository(primary!, h.runtime.store.triggers.get(primary!.origin.triggerId)))).toBeUndefined()
    const context = h.runtime.context({ kind: 'github', health: ['github'] })
    await observePull(context, { number: 30, title: 'Fix', state: 'open', html_url: 'https://github.com/acme/renamed/pull/30', user: { login: 'agent-bot' },
      head: { sha: 'abc', ref: `agent/${primary!.execution!.name}`, repo: { full_name: 'acme/renamed' } } })
    expect(h.runtime.store.tickets.get(primary!.id)!.follows).toEqual([{ thread: 'github:30', own: true }])
    deployment.mockReturnValue(testDeployment({ repositories: ['acme/widgets'] }))
    await h.runTool(`worker-${tools!.id}`, 'orchestrator_report', { state: 'failed', summary: 'offline' })
    await h.runtime.engine.retryTicket(tools!.id)
    await h.runtime.idle()
    expect(failure(h, tools!)).toMatchObject({ state: 'failed', summary: expect.stringContaining('other/tools is no longer a repository of the GitHub Source') })
  })
})

it('refuses to start Sessions without DSH\'s permission presets when workers run on this host', async () => {
  await expect(startRuntime(undefined, { without: ['permissionPresets'] })).rejects.toThrow('permission presets service is unavailable')
})

type Guard = (execution: { name: string; arguments: unknown }) => string | undefined
type Tools = { guard: (guard: Guard) => () => void; restrict: (filter: { allow?: readonly string[] }) => () => void }
const toolsOf = (sessionId: string) => (h!.agents.get(sessionId) as unknown as { ctx: { tools: Tools } }).ctx.tools
/** The first reason a Session's guards give for refusing `name`, or undefined when every guard lets it run. */
const refusal = (sessionId: string, name: string) =>
  vi.mocked(toolsOf(sessionId).guard).mock.calls.map(([guard]) => guard({ name, arguments: {} })).find(reason => reason !== undefined)
const allowed = (sessionId: string) => vi.mocked(toolsOf(sessionId).restrict).mock.calls.flatMap(([filter]) => filter.allow ?? [])
const denied = (name: string) => `${name} is not available to dsh-superagent Sessions`
const GLOBAL = ['bash', 'read', 'mcp__searxng__web_search', 'mcp__context7__query_docs', 'mcp__linear__save_issue', 'list_mcp_resources']
/** A runtime with one accepted ticket whose worker runs; `remoteWorkers` as given. */
async function withWorker(remoteWorkers: boolean): Promise<string> {
  h = await startRuntime(undefined, { globalTools: GLOBAL, ...remoteWorkers ? { machine: { remoteWorkers }, without: ['permissionPresets'] } : {} })
  const trigger = feishu('1', '@bot 修一下回归')
  h.runtime.receive(trigger)
  await h.runtime.idle()
  await h.route({ kind: 'accept', trigger_id: trigger.id, title: 'fix', worktree_name: 'fix-regression', acknowledgement: '收到。' })
  await h.runtime.idle()
  return `worker-${h.runtime.store.tickets.list()[0]!.id}`
}
/** DSH creates a Session `id` whose parent is `parent`, as it does for a subagent. */
async function subagent(id: string, parent: string | undefined): Promise<void> {
  await h!.controller.create({ sessionId: id })
  const agent = h!.agents.get(id)! as unknown as { session: { header: { parentSession?: string } } }
  agent.session.header = parent === undefined ? {} : { parentSession: parent }
  await h!.ctx.parallel('agent/created', { agent } as never)
}

it('refuses tools a host registers on each agent, such as dsh-yawn\'s session tools, only when workers run in remote sandboxes', async () => {
  const refused = async (remoteWorkers: boolean) => {
    const worker = await withWorker(remoteWorkers)
    const result = {
      worker: ['create_session', 'install_bundle', 'plugin_source', 'bash', 'orchestrator_report'].map(name => refusal(worker, name)),
      master: ['message_session', 'read', 'orchestrator_route'].map(name => refusal(h!.runtime.masterId, name)),
    }
    await h!.stop(); h = undefined
    return result
  }
  expect(await refused(true)).toEqual({
    worker: [denied('create_session'), denied('install_bundle'), denied('plugin_source'), undefined, undefined],
    master: [denied('message_session'), undefined, undefined],
  })
  expect(await refused(false)).toEqual({ worker: [undefined, undefined, undefined, undefined, undefined], master: [undefined, undefined, undefined] })
})

it('leaves settings and prompt saves to the signed-in panel when workers run in remote sandboxes', async () => {
  await withWorker(true)
  const master = h!.runtime.masterId
  for (const name of ['orchestrator_settings_save', 'orchestrator_prompts_save']) {
    expect(h!.tools.get(master)!.has(name)).toBe(false)
    expect(refusal(master, name)).toBe(denied(name))
  }
  expect(h!.tools.get(master)!.has('orchestrator_route')).toBe(true)
  await h!.stop()
  await withWorker(false)
  expect(['orchestrator_settings_save', 'orchestrator_prompts_save'].map(name => h!.tools.get(h!.runtime.masterId)!.has(name))).toEqual([true, true])
})

it('lets workers and their subagents use the web search and documentation MCP servers, and no other MCP tool', async () => {
  const worker = await withWorker(true)
  await subagent('child-1', worker)
  for (const id of [worker, 'child-1']) {
    expect(allowed(id)).toEqual(['read', 'bash', 'mcp__searxng__web_search', 'mcp__context7__query_docs'])
    expect(['mcp__searxng__web_search', 'mcp__context7__query_docs', 'mcp__searxng__later_tool'].map(name => refusal(id, name))).toEqual([undefined, undefined, undefined])
    expect(['mcp__linear__save_issue', 'list_mcp_resources', 'create_session', 'mcp__searxngx__a'].map(name => refusal(id, name)))
      .toEqual([denied('mcp__linear__save_issue'), denied('list_mcp_resources'), denied('create_session'), denied('mcp__searxngx__a')])
  }
  expect(allowed(h!.runtime.masterId).some(name => name.startsWith('mcp__'))).toBe(false)
  expect(refusal(h!.runtime.masterId, 'mcp__searxng__web_search')).toBe(denied('mcp__searxng__web_search'))
})

it('refuses every tool of a subagent it cannot place when workers run in remote sandboxes, and leaves other Sessions alone', async () => {
  const worker = await withWorker(true)
  const refusedAll = 'dsh-superagent cannot tell whose subagent this is; its tools are refused'
  // Deeper than the parent walk follows.
  let parent = worker
  for (let depth = 1; depth <= 10; depth++) { await subagent(`deep-${depth}`, parent); parent = `deep-${depth}` }
  expect(refusal('deep-8', 'bash')).toBeUndefined()
  expect(refusal('deep-10', 'bash')).toBe(refusedAll)
  // A worker Session whose ticket is gone, and a parent that is not loaded.
  await subagent('orphan-1', 'worker-missing')
  await subagent('lost-1', 'not-loaded')
  expect(['orphan-1', 'lost-1'].map(id => refusal(id, 'read'))).toEqual([refusedAll, refusedAll])
  // A person's own Session and its subagent.
  await subagent('person', undefined)
  await subagent('person-child', 'person')
  expect(['person', 'person-child'].map(id => vi.mocked(toolsOf(id).guard).mock.calls.length)).toEqual([0, 0])
})

describe('the Linear tools of a worker splitting an epic', () => {
  const EPIC = '2f1d7a0e-5b1c-4c3e-9a63-0d7b1e4f8a21'
  const LINEAR = ['get_issue', 'list_issues', 'list_comments', 'list_issue_labels', 'list_issue_statuses', 'save_issue', 'save_comment', 'delete_comment',
    'get_document', 'list_documents'].map(name => `mcp__linear__${name}`)
  const trigger = (id: string, source: string, meta: Record<string, unknown>) => ({ id, source, threads: [{ source, id }], actor: { source, id: 'alice' },
    human: true, at: '2026-11-13T00:00:00Z', text: 'split it', meta }) as Trigger
  const ticket = (id: string, origin: string, ended?: boolean) => ({ id, title: id, decisionId: `d-${id}`, channels: [], assignments: [], inputs: [], undelivered: [],
    mandate: { strength: 'explicit', policyVersion: '', basis: { via: 'listed' }, actor: { source: 'linear', id: 'alice' }, scope: '' },
    createdAt: '', updatedAt: '', origin: { triggerId: origin, triggerIds: [origin] },
    ...ended ? { ended: { at: '2026-11-13T00:00:00Z', by: 'person', outcome: 'stopped' } } : {} }) as unknown as Ticket
  const tickets = { split: 'linear:split', plain: 'linear:plain', github: 'github:split', ended: 'linear:ended', endedPlain: 'linear:ended-plain', bare: 'linear:bare',
    docs: 'linear:docs', manyDocs: 'linear:many-docs', endedDocs: 'linear:ended-docs', noDocs: 'linear:no-docs', badDocs: 'linear:bad-docs' }
  const DOC = '3f682b79ba44', DOC_2 = '0a1b2c3d4e5f', DOC_SLUG = `valhalla-39-design-upgrade-and-regression-corpus-${DOC}`
  const DOC_URL = `https://linear.app/h-cloud/document/${DOC_SLUG}`
  const MANY_DOCS = Array.from({ length: 25 }, (_, n) => n < 2 ? n : n.toString(16).padStart(12, '0'))
  const UNLINKED = GLOBAL.filter(name => !name.startsWith('mcp__linear__'))
  async function start(globalTools: string[] = [...UNLINKED, ...LINEAR], realTools = false): Promise<void> {
    h = await startRuntime(store => {
      store.triggers.save(trigger('t-split', 'linear', { mode: 'split', issue: EPIC, identifier: 'ROU-592', documents: [DOC] }))
      store.triggers.save(trigger('t-plain', 'linear', { issue: EPIC, identifier: 'ROU-592' }))
      store.triggers.save(trigger('t-github', 'github', { mode: 'split', issue: EPIC, identifier: 'ROU-592', documents: [DOC] }))
      store.triggers.save(trigger('t-bare', 'linear', { documents: [DOC] }))
      store.triggers.save(trigger('t-docs', 'linear', { issue: EPIC, identifier: 'ROU-592', documents: [DOC, DOC_2.toUpperCase()] }))
      store.triggers.save(trigger('t-many-docs', 'linear', { issue: EPIC, identifier: 'ROU-592', documents: MANY_DOCS }))
      store.triggers.save(trigger('t-no-docs', 'linear', { issue: EPIC, identifier: 'ROU-592', documents: [] }))
      store.triggers.save(trigger('t-bad-docs', 'linear', { issue: EPIC, identifier: 'ROU-592', documents: [42, 'ROU-592', `x-${DOC}`, null] }))
      store.tickets.save(ticket(tickets.split, 't-split'))
      store.tickets.save(ticket(tickets.plain, 't-plain'))
      store.tickets.save(ticket(tickets.github, 't-github'))
      store.tickets.save(ticket(tickets.ended, 't-split', true))
      store.tickets.save(ticket(tickets.endedPlain, 't-plain', true))
      store.tickets.save(ticket(tickets.bare, 't-bare'))
      store.tickets.save(ticket(tickets.docs, 't-docs'))
      store.tickets.save(ticket(tickets.manyDocs, 't-many-docs'))
      store.tickets.save(ticket(tickets.endedDocs, 't-docs', true))
      store.tickets.save(ticket(tickets.noDocs, 't-no-docs'))
      store.tickets.save(ticket(tickets.badDocs, 't-bad-docs'))
    }, { globalTools, machine: { remoteWorkers: true }, without: ['permissionPresets'], realTools })
    for (const id of Object.values(tickets)) await subagent(`worker-${id}`, undefined)
  }
  const call = (sessionId: string, name: string, args: unknown = {}) =>
    vi.mocked(toolsOf(sessionId).guard).mock.calls.map(([guard]) => guard({ name, arguments: args })).find(reason => reason !== undefined)
  const READS = LINEAR.slice(0, 5)
  const OWN_READS = ['mcp__linear__get_issue', 'mcp__linear__list_comments']
  const NOT_OWN = LINEAR.filter(name => !OWN_READS.includes(name))
  const OWN_ONLY = 'Only ROU-592 may be read: pass its id or identifier as get_issue\'s id or list_comments\' issueId'
  const DOCS_ONLY = 'Only documents the description of ROU-592 links may be read: pass such a link, or the id it ends with, as get_document\'s id'
  const UPLOAD_TYPE = 'Only image/png, image/jpeg, image/webp uploads are allowed'
  const UPLOAD_SIZE = 'Upload size must be a whole number of bytes from 1 to 10 MiB'
  const UPLOAD_NAME = 'Upload filename must be 1 to 200 characters, not only blanks, without /, \\ or NUL'
  /** What reached stderr, the only output of a plugin's that reaches dsh-yawn's container log. */
  const stderr: string[] = []
  beforeEach(() => {
    stderr.length = 0
    vi.spyOn(process.stderr, 'write').mockImplementation(chunk => { stderr.push(String(chunk)); return true })
  })

  it('lets a split worker and its subagents read Linear and create sub-issues of its epic only', async () => {
    await start()
    const worker = `worker-${tickets.split}`
    await subagent('split-child', worker)
    for (const id of [worker, 'split-child']) {
      expect(allowed(id)).toEqual(['read', 'bash', 'mcp__searxng__web_search', 'mcp__context7__query_docs', ...LINEAR.slice(0, 6)])
      expect(READS.map(name => call(id, name))).toEqual(READS.map(() => undefined))
      expect([call(id, 'mcp__linear__get_issue', { id: 'ROU-701' }), call(id, 'mcp__linear__list_comments', { issueId: 'ROU-701' })]).toEqual([undefined, undefined])
      for (const parentId of [EPIC, EPIC.toUpperCase(), 'ROU-592', 'rou-592']) {
        expect(call(id, 'mcp__linear__save_issue', { title: 'Part', team: 'ROU', parentId })).toBeUndefined()
      }
      expect(call(id, 'mcp__linear__save_issue', { id: 'ROU-700', parentId: 'ROU-592', title: 'Moved' }))
        .toBe('Only new sub-issues of ROU-592 may be created; updating an issue is refused')
      for (const args of [{ title: 'Part', parentId: 'ROU-593' }, { title: 'Part' }, { title: 'Part', parentId: 592 }, undefined]) {
        expect(call(id, 'mcp__linear__save_issue', args)).toBe('Only sub-issues of ROU-592 may be created')
      }
      expect(['mcp__linear__save_comment', 'mcp__linear__delete_comment'].map(name => call(id, name)))
        .toEqual([denied('mcp__linear__save_comment'), denied('mcp__linear__delete_comment')])
      expect(['mcp__searxng__web_search', 'mcp__context7__query_docs'].map(name => call(id, name))).toEqual([undefined, undefined])
    }
  })

  it('lets any other Linear worker and its subagents read only their own issue and its comments', async () => {
    await start()
    await subagent('plain-child', `worker-${tickets.plain}`)
    for (const id of [`worker-${tickets.plain}`, 'plain-child']) {
      expect(allowed(id)).toEqual(['read', 'bash', 'mcp__searxng__web_search', 'mcp__context7__query_docs', ...OWN_READS])
      for (const own of [EPIC, EPIC.toUpperCase(), 'ROU-592', 'rou-592']) {
        expect(call(id, 'mcp__linear__get_issue', { id: own, includeRelations: true })).toBeUndefined()
        expect(call(id, 'mcp__linear__list_comments', { issueId: own, limit: 50 })).toBeUndefined()
      }
      for (const args of [{ id: 'ROU-593' }, { id: '' }, { id: 592 }, { issueId: 'ROU-592' }, {}, undefined]) {
        expect(call(id, 'mcp__linear__get_issue', args)).toBe(OWN_ONLY)
      }
      for (const args of [{ issueId: 'ROU-593' }, { issueId: 592 }, { id: 'ROU-592' }, { projectId: 'P-ROU-1' }, { issueId: 'ROU-592', projectId: 'P-ROU-1' },
        { issueId: 'ROU-592', documentId: 'doc' }, {}, undefined]) {
        expect(call(id, 'mcp__linear__list_comments', args)).toBe(OWN_ONLY)
      }
      expect(NOT_OWN.map(name => call(id, name, { id: 'ROU-592', parentId: 'ROU-592' }))).toEqual(NOT_OWN.map(denied))
    }
  })

  it('lets a Linear worker that does not split, and its subagents, read only the documents its own issue links', async () => {
    await start()
    const [get, list] = ['mcp__linear__get_document', 'mcp__linear__list_documents']
    await subagent('docs-child', `worker-${tickets.docs}`)
    for (const id of [`worker-${tickets.docs}`, 'docs-child']) {
      expect(allowed(id)).toEqual(['read', 'bash', 'mcp__searxng__web_search', 'mcp__context7__query_docs', ...OWN_READS, get])
      for (const own of [DOC, DOC.toUpperCase(), DOC_2, DOC_SLUG, `other-title-${DOC_2}`, DOC_URL, `https://linear.app/h-cloud/document/${DOC_2}`]) {
        expect(call(id, get!, { id: own })).toBeUndefined()
      }
      for (const other of ['aaaaaaaaaaaa', `${DOC}0`, `0${DOC}`, `some-title-${DOC}-more`, `e82ea5e9-ac38-4270-92be-${DOC}`, 'ROU-592', EPIC, '', ` ${DOC}`, 'Valhalla 3.9: design',
        `http://linear.app/h-cloud/document/${DOC_SLUG}`, `https://linear.app.example.com/h-cloud/document/${DOC_SLUG}`, `https://example.com/h-cloud/document/${DOC_SLUG}`,
        `https://example.com/?next=${DOC_URL}`, `https://linear.app/h-cloud/issue/${DOC_SLUG}`, `https://linear.app/h-cloud/document/aaaaaaaaaaaa`,
        `https://linear.app/h-cloud/document/e82ea5e9-ac38-4270-92be-${DOC}`, `${DOC_URL}/edit`, `${DOC_URL}?x=1`, `${DOC_URL}#part`]) {
        expect(call(id, get!, { id: other })).toBe(DOCS_ONLY)
      }
      for (const args of [{ id: 42 }, { id: [DOC] }, { slug: DOC }, { documentId: DOC }, {}, undefined]) expect(call(id, get!, args)).toBe(DOCS_ONLY)
      expect(call(id, list!, { query: 'design' })).toBe(denied(list!))
      expect(call(id, 'mcp__linear__get_issue', { id: 'ROU-592' })).toBeUndefined()
      expect(call(id, 'mcp__linear__get_issue', { id: DOC })).toBe(OWN_ONLY)
      expect(call(id, 'mcp__linear__list_comments', { issueId: 'ROU-592', documentId: DOC })).toBe(OWN_ONLY)
    }
  })

  it('counts only the first 20 entries of a Trigger\'s linked documents', async () => {
    await start()
    const worker = `worker-${tickets.manyDocs}`
    expect(MANY_DOCS.map(id => call(worker, 'mcp__linear__get_document', { id }))).toEqual(MANY_DOCS.map((_, n) => n >= 2 && n < 20 ? undefined : DOCS_ONLY))
  })

  it('gives get_document to no worker whose Trigger carries no valid linked document, as before', async () => {
    await start()
    await subagent('plain-child', `worker-${tickets.plain}`)
    for (const id of [`worker-${tickets.plain}`, 'plain-child', `worker-${tickets.noDocs}`, `worker-${tickets.badDocs}`]) {
      expect(allowed(id)).toEqual(['read', 'bash', 'mcp__searxng__web_search', 'mcp__context7__query_docs', ...OWN_READS])
      expect([DOC, 'ROU-592', `x-${DOC}`].map(value => call(id, 'mcp__linear__get_document', { id: value }))).toEqual([1, 2, 3].map(() => denied('mcp__linear__get_document')))
    }
    expect(call(`worker-${tickets.endedDocs}`, 'mcp__linear__get_document', { id: DOC })).toBe('Ticket ended; new work needs a new authorized ticket')
  })

  it('gives no Linear reads to a Linear worker whose Trigger names no issue', async () => {
    await start()
    const worker = `worker-${tickets.bare}`
    expect(allowed(worker)).toEqual(['read', 'bash', 'mcp__searxng__web_search', 'mcp__context7__query_docs'])
    expect(LINEAR.map(name => call(worker, name, { id: 'ROU-592', issueId: 'ROU-592' }))).toEqual(LINEAR.map(denied))
  })

  it('refuses every Linear tool to GitHub workers, their subagents, an ended ticket\'s worker and the main Session', async () => {
    await start()
    await subagent('github-child', `worker-${tickets.github}`)
    for (const id of [`worker-${tickets.github}`, 'github-child']) {
      expect(allowed(id)).toEqual(['read', 'bash', 'mcp__searxng__web_search', 'mcp__context7__query_docs'])
      expect(LINEAR.map(name => call(id, name, { id: 'ROU-592', issueId: 'ROU-592', parentId: 'ROU-592' }))).toEqual(LINEAR.map(denied))
      expect(['mcp__searxng__web_search', 'mcp__context7__query_docs'].map(name => call(id, name))).toEqual([undefined, undefined])
    }
    const ended = 'Ticket ended; new work needs a new authorized ticket'
    for (const id of [`worker-${tickets.ended}`, `worker-${tickets.endedPlain}`]) {
      expect([...LINEAR, 'mcp__searxng__web_search', 'bash'].map(name => call(id, name, { id: 'ROU-592', issueId: 'ROU-592', parentId: 'ROU-592' })))
        .toEqual([...LINEAR, 'mcp__searxng__web_search', 'bash'].map(() => ended))
    }
    const master = h!.runtime.masterId
    expect(allowed(master).some(name => name.startsWith('mcp__'))).toBe(false)
    expect(LINEAR.map(name => call(master, name, { parentId: 'ROU-592' }))).toEqual(LINEAR.map(denied))
  })

  describe('in DSH\'s tool registry', () => {
    // As dsh-yawn names them: its server `linear` mounts LiteLLM's `linear_app` endpoint, which prefixes each tool with its name.
    const SERVED = (server: string, names: string[]) => names.map(name => `mcp__${server}__${server === 'linear' ? 'linear_app' : server}-${name}`)
    const LITELLM = SERVED('linear', ['get_issue', 'list_issues', 'list_comments', 'list_issue_labels', 'list_issue_statuses', 'save_issue', 'save_comment',
      'get_document', 'list_documents'])
    const SEARCH = SERVED('searxng', ['searxng_web_search'])
    const registry = () => h!.ctx.tools as unknown as ToolRuntime
    const agentOf = (id: string) => h!.agents.get(id) as never
    const mcpOf = (id: string) => registry().getAll().map(tool => tool.name)
      .filter(name => (name.startsWith('mcp__') || name.includes('mcp_resource')) && registry().get(name, agentOf(id)) !== undefined)
    /** The first reason the registry's guards, global then along the agent's scope chain, give for refusing a call. */
    const reason = (id: string, name: string, args: unknown = {}) => (registry() as unknown as { checkGuards: (exec: unknown) => { reason: string } | undefined })
      .checkGuards({ name, arguments: args, agent: agentOf(id) })?.reason
    const logs: string[] = []
    /** Mounts MCP servers at the host root, as dsh-yawn does once they connect; returns their unmount. */
    const connect = (names: string[]) => { const disposers = names.map(name => registry().register(toolDefinition(name) as never)); return () => { disposers.forEach(dispose => { dispose() }) } }
    beforeEach(() => { logs.length = 0 })
    async function startReal(): Promise<void> {
      await start(['list_mcp_resources'], true)
      h!.ctx.logger.exporter({ levels: { default: 3 }, export: message => { logs.push(`${message.type}: ${format(...message.args as [string])}`) } })
    }

    it('admits the Linear tools of servers that connect after the split worker and its subagent started, and keeps them across a reconnect', { timeout: 20_000 }, async () => {
      await startReal()
      const worker = `worker-${tickets.split}`
      await subagent('split-child', worker)
      expect(mcpOf(worker)).toEqual([])
      const disconnect = connect([...SEARCH, ...LITELLM, 'mcp__context7__context7-query-docs'])
      for (const id of [worker, 'split-child']) {
        expect(mcpOf(id)).toEqual([...SEARCH, ...LITELLM.slice(0, 6), 'mcp__context7__context7-query-docs'])
        expect(reason(id, LITELLM[5]!, { title: 'Part', parentId: 'ROU-592' })).toBeUndefined()
        expect(reason(id, LITELLM[5]!, { title: 'Part', parentId: 'ROU-1' })).toBe('Only sub-issues of ROU-592 may be created')
        expect(reason(id, LITELLM[5]!, { id: 'ROU-700', parentId: 'ROU-592' })).toBe('Only new sub-issues of ROU-592 may be created; updating an issue is refused')
        expect([LITELLM[6]!, 'list_mcp_resources'].map(name => reason(id, name))).toEqual([denied(LITELLM[6]!), denied('list_mcp_resources')])
      }
      const plain = `worker-${tickets.plain}`
      const ownReads = [LITELLM[0]!, LITELLM[2]!]
      expect(mcpOf(plain)).toEqual([...SEARCH, ...ownReads, 'mcp__context7__context7-query-docs'])
      expect([reason(plain, LITELLM[0]!, { id: 'ROU-592' }), reason(plain, LITELLM[2]!, { issueId: EPIC })]).toEqual([undefined, undefined])
      expect([reason(plain, LITELLM[0]!, { id: 'ROU-1' }), reason(plain, LITELLM[2]!, {})]).toEqual([OWN_ONLY, OWN_ONLY])
      const others = LITELLM.filter(name => !ownReads.includes(name))
      expect(others.map(name => reason(plain, name, { id: 'ROU-592', parentId: 'ROU-592' }))).toEqual(others.map(denied))
      expect(mcpOf(`worker-${tickets.github}`)).toEqual([...SEARCH, 'mcp__context7__context7-query-docs'])
      expect(LITELLM.map(name => reason(`worker-${tickets.github}`, name, { id: 'ROU-592', parentId: 'ROU-592' }))).toEqual(LITELLM.map(denied))
      const master = h!.runtime.masterId
      expect(mcpOf(master)).toEqual([])
      expect(LITELLM.map(name => reason(master, name, { parentId: 'ROU-592' }))).toEqual(LITELLM.map(denied))
      disconnect()
      expect(mcpOf(worker)).toEqual([])
      connect(LITELLM)
      expect(mcpOf(worker)).toEqual(LITELLM.slice(0, 6))
      expect(stderr).toContain(`dsh-superagent built the tools of ${worker} for ticket ${tickets.split} splitting ROU-592 WITHOUT any Linear tool; the linear MCP server serves none\n`)
      expect(logs).toContainEqual(expect.stringContaining(`warn: dsh-superagent built the tools of ${worker} for ticket ${tickets.split} splitting ROU-592 WITHOUT any Linear tool; `))
      expect(logs).toContain(`info: dsh-superagent built the tools of ${worker} for ticket ${tickets.split} splitting ROU-592; Linear tools: ${LITELLM.slice(0, 6).join(', ')}`)
      const plainLines = stderr.filter(line => line.includes(`worker-${tickets.plain}`))
      expect([plainLines[0], plainLines.at(-1)]).toEqual([
        `dsh-superagent built the tools of worker-${tickets.plain} for Linear ticket ${tickets.plain} (ROU-592) WITHOUT any Linear tool; the linear MCP server serves none\n`,
        `dsh-superagent built the tools of worker-${tickets.plain} for Linear ticket ${tickets.plain} (ROU-592); Linear tools: ${ownReads.join(', ')}\n`])
      expect(stderr.filter(line => line.includes(`worker-${tickets.github}`))).toEqual([])
      expect(stderr).toContain(`dsh-superagent built the tools of ${worker} for ticket ${tickets.split} splitting ROU-592; Linear tools: ${LITELLM.slice(0, 6).join(', ')}\n`)
    })

    it('admits prepare_file_upload to every Linear worker and its subagent once the server connects, and to no other Session', async () => {
      await startReal()
      const [upload] = SERVED('linear', ['prepare_file_upload'])
      await subagent('plain-child', `worker-${tickets.plain}`)
      connect([...LITELLM, upload!])
      expect(mcpOf(`worker-${tickets.split}`)).toEqual([...LITELLM.slice(0, 6), upload])
      for (const id of [`worker-${tickets.plain}`, 'plain-child']) {
        expect(mcpOf(id)).toEqual([LITELLM[0], LITELLM[2], upload])
        expect(reason(id, upload!, { filename: 'shot.png', contentType: 'image/png', size: 2048 })).toBeUndefined()
        expect(reason(id, upload!, { filename: 'shot.svg', contentType: 'image/svg+xml', size: 2048 })).toBe(UPLOAD_TYPE)
      }
      for (const id of [`worker-${tickets.github}`, h!.runtime.masterId]) {
        expect(mcpOf(id)).toEqual([])
        expect(reason(id, upload!, { filename: 'shot.png', contentType: 'image/png', size: 2048 })).toBe(denied(upload!))
      }
      const plainTools = [LITELLM[0], LITELLM[2], upload].join(', ')
      expect(logs).toContain(`info: dsh-superagent built the tools of worker-${tickets.plain} for Linear ticket ${tickets.plain} (ROU-592); Linear tools: ${plainTools}`)
      expect(stderr).toContain(`dsh-superagent built the tools of worker-${tickets.plain} for Linear ticket ${tickets.plain} (ROU-592); Linear tools: ${plainTools}\n`)
    })

    it('admits get_document for linked documents to a Linear worker that does not split and its subagent, and to no other Session', async () => {
      await startReal()
      const [get, list] = [LITELLM[7]!, LITELLM[8]!]
      const docs = `worker-${tickets.docs}`
      await subagent('docs-child', docs)
      connect(LITELLM)
      for (const id of [docs, 'docs-child']) {
        expect(mcpOf(id)).toEqual([LITELLM[0], LITELLM[2], get])
        expect([DOC, DOC_SLUG, DOC_URL, DOC_2].map(value => reason(id, get, { id: value }))).toEqual([undefined, undefined, undefined, undefined])
        expect([reason(id, get, { id: 'aaaaaaaaaaaa' }), reason(id, get, {})]).toEqual([DOCS_ONLY, DOCS_ONLY])
        expect(reason(id, list)).toBe(denied(list))
      }
      for (const id of [`worker-${tickets.split}`, `worker-${tickets.plain}`, `worker-${tickets.github}`, `worker-${tickets.bare}`, `worker-${tickets.noDocs}`,
        `worker-${tickets.badDocs}`, h!.runtime.masterId]) {
        expect(mcpOf(id)).not.toContain(get)
        expect([get, list].map(name => reason(id, name, { id: DOC }))).toEqual([denied(get), denied(list)])
      }
      expect(reason(`worker-${tickets.endedDocs}`, get, { id: DOC })).toBe('Ticket ended; new work needs a new authorized ticket')
      const tools = [LITELLM[0], LITELLM[2], get].join(', ')
      expect(logs).toContain(`info: dsh-superagent built the tools of ${docs} for Linear ticket ${tickets.docs} (ROU-592); Linear tools: ${tools}`)
      expect(stderr).toContain(`dsh-superagent built the tools of ${docs} for Linear ticket ${tickets.docs} (ROU-592); Linear tools: ${tools}\n`)
    })

    it('admits Linear tools by their bare and linear_app- names only, refusing another server\'s prefix', async () => {
      await startReal()
      const worker = `worker-${tickets.split}`
      const foreign = ['mcp__linear__github-list_issues', 'mcp__linear__x-save_issue', 'mcp__linear__linear_app2-get_issue', 'mcp__linear__-get_issue']
      connect([...LITELLM, ...foreign])
      expect(mcpOf(worker)).toEqual(LITELLM.slice(0, 6))
      expect(foreign.map(name => reason(worker, name, { title: 'Part', parentId: 'ROU-592' }))).toEqual(foreign.map(denied))
    })

    it('warns when a worker still lacks the tool to upload or, splitting, to create issues a minute after it started', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      try {
        await startReal()
        const lacks = (id: string) => logs.filter(line => line.startsWith('warn: ') && line.includes(`worker ${id} `) && line.includes('still lacks'))
        const line = (id: string, ticket: string, tools: string) => `warn: dsh-superagent worker ${id} for ticket ${ticket} still lacks the Linear tools ${tools} 60 s after it started; it has only `
        const split = `worker-${tickets.split}`, plain = `worker-${tickets.plain}`
        const [retrieve, upload, create] = SERVED('linear', ['RetrieveEntities', 'PrepareFileUpload', 'CreateIssue']) as [string, string, string]
        const disconnect = connect([retrieve])
        vi.advanceTimersByTime(60_000)
        expect(lacks(split)).toEqual([`${line(split, tickets.split, 'CreateIssue, PrepareFileUpload')}${retrieve}`])
        expect(lacks(plain)).toEqual([`${line(plain, tickets.plain, 'PrepareFileUpload')}${retrieve}`])
        disconnect()
        for (const [served, missing] of [[[retrieve, upload], 'CreateIssue'], [[retrieve, create], 'PrepareFileUpload'], [[retrieve, create, upload], undefined],
          [SERVED('linear', ['save_issue', 'prepare_file_upload']), undefined]] as const) {
          logs.length = 0
          const off = connect([...served])
          await h!.ctx.parallel('agent/disposed', { agent: h!.agents.get(split) } as never); h!.agents.delete(split)
          await subagent(split, undefined)
          vi.advanceTimersByTime(60_000)
          expect(lacks(split)).toEqual(missing ? [`${line(split, tickets.split, missing)}${served.join(', ')}`] : [])
          off()
        }
      } finally { vi.useRealTimers() }
    })

    it('gives a split worker re-created after a restart the Linear tools of servers that connected before it', async () => {
      await startReal()
      const worker = `worker-${tickets.split}`
      connect(LITELLM)
      await h!.ctx.parallel('agent/disposed', { agent: h!.agents.get(worker) } as never)
      h!.agents.delete(worker)
      await subagent(worker, undefined)
      expect(mcpOf(worker)).toEqual(LITELLM.slice(0, 6))
    })

    it('warns when a split worker still has no Linear tools a minute after it started, unless they came or it was released', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      try {
        await startReal()
        const worker = `worker-${tickets.split}`
        const warnings = (id = worker) => logs.filter(line => line.startsWith('warn: ') && line.includes(`worker ${id} `) && line.includes('still has no Linear tools'))
        vi.advanceTimersByTime(59_999)
        expect(warnings()).toEqual([])
        vi.advanceTimersByTime(1)
        const warning = `dsh-superagent worker ${worker} for ticket ${tickets.split} still has no Linear tools 60 s after it started, so it cannot read `
          + 'its issue or upload screenshots; the linear MCP server serves none'
        expect(warnings()).toEqual([`warn: ${warning}`])
        expect(stderr).toContain(`${warning}\n`)
        expect(warnings(`worker-${tickets.plain}`)).toHaveLength(1)
        expect(warnings(`worker-${tickets.github}`)).toEqual([])
        const recreate = async () => { await release(); await subagent(worker, undefined) }
        const release = async () => { await h!.ctx.parallel('agent/disposed', { agent: h!.agents.get(worker) } as never); h!.agents.delete(worker) }
        await recreate()
        await release()
        vi.advanceTimersByTime(60_000)
        await subagent(worker, undefined)
        connect(LITELLM)
        vi.advanceTimersByTime(60_000)
        expect(warnings()).toHaveLength(1)
      } finally { vi.useRealTimers() }
    })
  })

  describe('Linear\'s current tool names', () => {
    const NOW = ['RetrieveEntities', 'DescribeEntityTypes', 'ListIssues', 'ListIssueLabels', 'CreateIssue', 'PrepareFileUpload', 'UpdateIssue', 'PostComment',
      'QueryIssueActivity', 'SearchEntities', 'ListDocuments', 'CreateFile'].map(name => `mcp__linear__linear_app-${name}`)
    const [retrieve, describeTypes, list, labels, create, upload] = NOW as [string, string, string, string, string, string]
    const issue = (id: unknown = 'ROU-592') => ({ type: 'Issue', id }), document = (id: unknown = DOC) => ({ type: 'Document', id })
    const NESTED = 'A nested select is allowed on comments and their replies only, as it could read other entities; select other fields with true'
    const OWN = 'Only the Issue ROU-592 and the Documents its description links may be read: pass entities with type and id, and optionally selectByType for those types'
    const nowOf = (id: string) => allowed(id).filter(name => name.startsWith('mcp__linear__'))

    it('admits the same reads, creation and upload under the current names, beside the older ones, and nothing else', async () => {
      await start([...UNLINKED, ...LINEAR, ...NOW])
      await subagent('split-child', `worker-${tickets.split}`)
      for (const id of [`worker-${tickets.split}`, 'split-child']) {
        expect(nowOf(id)).toEqual([...LINEAR.slice(0, 6), ...NOW.slice(0, 6)])
        expect(NOW.slice(6).map(name => call(id, name))).toEqual(NOW.slice(6).map(denied))
      }
      expect(nowOf(`worker-${tickets.plain}`)).toEqual([...OWN_READS, retrieve, describeTypes, upload])
      expect([list, labels, create].map(name => call(`worker-${tickets.plain}`, name, { parent: { id: EPIC } }))).toEqual([list, labels, create].map(denied))
      expect(nowOf(`worker-${tickets.bare}`)).toEqual([upload])
      expect(nowOf(`worker-${tickets.github}`)).toEqual([])
      expect(NOW.map(name => call(h!.runtime.masterId, name))).toEqual(NOW.map(denied))
    })
    it('lets a worker retrieve only its own issue and the documents that issue links', async () => {
      await start([...UNLINKED, ...NOW])
      await subagent('docs-child', `worker-${tickets.docs}`)
      for (const id of [`worker-${tickets.docs}`, 'docs-child']) {
        const read = (args: unknown) => call(id, retrieve, args)
        for (const entities of [[issue()], [issue(EPIC.toUpperCase())], [document()], [document(DOC_URL)], [issue('rou-592'), document(DOC_SLUG), document(DOC_2)]]) {
          expect(read({ entities })).toBeUndefined()
        }
        for (const entities of [[issue('ROU-593')], [issue(), issue('ROU-593')], [document('aaaaaaaaaaaa')], [issue(), document(`e82ea5e9-ac38-4270-92be-${DOC}`)], [issue(DOC)],
          [document('ROU-592')], [{ type: 'Project', id: 'ROU-592' }], [{ type: 'issue', id: 'ROU-592' }], [{ id: 'ROU-592' }], ['ROU-592'], [issue([EPIC])], [], 'ROU-592', undefined]) {
          expect(read({ entities })).toBe(OWN)
        }
        expect([read(undefined), read([issue()]), read({ entities: [issue()], ids: ['ROU-593'] })]).toEqual([OWN, OWN, OWN])
      }
      expect(call(`worker-${tickets.plain}`, retrieve, { entities: [issue()] })).toBeUndefined()
      expect(call(`worker-${tickets.plain}`, retrieve, { entities: [document()] })).toBe(OWN)
    })
    it('refuses a field selection that follows a relation to another entity', async () => {
      await start([...UNLINKED, ...NOW])
      const read = (selectByType: unknown) => call(`worker-${tickets.docs}`, retrieve, { entities: [issue(), document()], selectByType })
      expect(read({ Issue: { description: { grep: 'goal' }, parentIssue: true, comments: { limit: 20, select: { body: true, author: true, replies: { select: { body: true } } } } },
        Document: { body: { offset: 0, limit: 50 } } })).toBeUndefined()
      for (const field of ['parentIssue', 'subIssues', 'relations', 'project', 'documents', 'pullRequests']) expect(read({ Issue: { [field]: { select: { description: true } } } })).toBe(NESTED)
      expect(read({ Issue: { comments: { select: { author: { select: { email: true } } } } } })).toBe(NESTED)
      expect(read({ Document: { parent: { select: { description: true } } } })).toBe(NESTED)
      expect(read({ Issue: { comments: { select: [] } } })).toBe(NESTED)
      expect([read({ User: { email: true } }), read([])]).toEqual([OWN, OWN])
      const split = `worker-${tickets.split}`
      for (const name of [list, labels]) {
        expect(call(split, name, { view: { type: 'All' }, select: { id: true } })).toBeUndefined()
        expect(call(split, name, { view: { type: 'All' }, select: { team: { select: { documents: true } } } })).toBe(NESTED)
      }
    })
    it('lets a split worker retrieve issues and teams, and create sub-issues of its epic only', async () => {
      await start([...UNLINKED, ...NOW])
      const id = `worker-${tickets.split}`
      expect(call(id, retrieve, { entities: [issue('ROU-701'), { type: 'Team', id: 'ROU' }], selectByType: { Team: { issueStates: true } } })).toBeUndefined()
      const types = 'Only entities of type Issue and Team may be read: pass entities with type and id, and optionally selectByType for those types'
      expect(call(id, retrieve, { entities: [document()] })).toBe(types)
      const make = (args: object) => call(id, create, { title: 'Part', ...args })
      const parent = { id: EPIC }
      expect(make({ parent, team: { key: 'ROU' }, relationships: [{ isBlockedBy: 'x' }] })).toBeUndefined()
      for (const other of [{}, { parent: { id: tickets.plain } }, { parent: { id: 'ROU-592' } }, { parent: EPIC }, { parentId: EPIC }]) {
        expect(make(other)).toBe(`Only sub-issues of ROU-592 may be created: pass {"id": "${EPIC}"} as parent`)
      }
      for (const field of ['sharedWith', 'state', 'assignee', 'delegate']) expect(make({ parent, [field]: { id: EPIC } })).toBe(`${field} may not be set on a new sub-issue`)
      for (const relationships of [[{ isDuplicatedBy: 'x' }], [{ isDuplicateOf: 'x' }], [{ isRelatedTo: 'x', unrelatedTo: 'x' }], {}]) {
        expect(make({ parent, relationships })).toBe('A new sub-issue may only have the relationships isRelatedTo, isBlocking, isBlockedBy')
      }
    })
    it('takes only plain ids and linear.app links of the requested type, before it checks what a worker may read', async () => {
      await start([...UNLINKED, ...NOW])
      const ID = 'entity id not allowed: pass the plain id, such as ABC-123, or a linear.app link of the requested type (Issue or Document) without query or fragment'
      const base = 'https://linear.app/acme', own = `${base}/issue/ROU-592`, team = (id: string) => ({ type: 'Team', id })
      const split = (entity: object) => call(`worker-${tickets.split}`, retrieve, { entities: [issue(), entity] })
      for (const entity of [issue(own), issue(`${own}/fix-the-login-2`), issue(EPIC), team('ROU'), team(EPIC)]) expect(split(entity)).toBeUndefined()
      const wrong = [`${own}?x=1`, `${own}#comment-1`, `${own}/`, `${own}/a/b`, `${own}/..`, `${own}\n`, `x${own}`, `\n${own}`, own.replace('https', 'http'), own.replace('https', 'HTTPS'),
        own.replace('https://linear.app', ''), own.replace('linear.app', 'LINEAR.app'), own.replace('linear.app', 'linearXapp'), own.replace('linear.app', 'linear.app.example.com'),
        own.replace('linear.app', 'user@linear.app'), own.replace('linear.app', 'linear.app:443'), own.replace('/acme', ''), own.replace('/acme', '/..'), `${base}/issue/ROU`, `${base}/issue/ROU-\u0661`,
        `${base}/project/plan-01`, `${base}/document/plan-${DOC}`, `${base}/team/ROU`, 'ROU-592\n', ' ROU-592', 'ROU%2D592', '']
      for (const id of wrong) expect(split(issue(id)), id).toBe(ID)
      for (const id of [own, `${base}/team/ROU`, `${base}/project/plan-01`]) expect(split(team(id)), id).toBe(ID)
      const docs = (entity: object) => call(`worker-${tickets.docs}`, retrieve, { entities: [entity] })
      for (const id of [`${DOC_URL}?x=1`, `${DOC_URL}#h`, DOC_URL.replace('https', 'HTTPS'), DOC_URL.replace('/document/', '/Document/'), DOC_URL.replace('/document/', '/issue/')]) expect(docs(document(id)), id).toBe(ID)
      expect(docs(issue(`${base}/document/plan-${DOC}`))).toBe(ID)
      expect(docs(document(`${base}/document/plan-aaaaaaaaaaaa`))).toBe(OWN)
    })
    it('lets an upload name only the worker\'s own issue', async () => {
      await start([...UNLINKED, ...NOW])
      const IMAGE = { filename: 'shot.png', contentType: 'image/png', size: 4096 }
      for (const id of [`worker-${tickets.plain}`, `worker-${tickets.split}`]) {
        expect([call(id, upload, IMAGE), call(id, upload, { ...IMAGE, issue: { id: EPIC } })]).toEqual([undefined, undefined])
        for (const other of [{ id: 'ROU-593' }, {}, EPIC, null]) expect(call(id, upload, { ...IMAGE, issue: other })).toBe('An upload may name only ROU-592 as its issue; omit issue otherwise')
        expect(call(id, upload, { ...IMAGE, contentType: 'application/pdf' })).toBe(UPLOAD_TYPE)
      }
    })
    it('warns at the start of a worker whose Linear server serves only tools it may not use, and names them', async () => {
      await start([...UNLINKED, 'mcp__linear__linear_app-FetchIssue'])
      expect(stderr).toContain(`dsh-superagent built the tools of worker-${tickets.plain} for Linear ticket ${tickets.plain} (ROU-592) WITHOUT any Linear tool; `
        + 'the linear MCP server serves only tools it may not use: mcp__linear__linear_app-FetchIssue\n')
    })
  })

  describe('prepare_file_upload', () => {
    const UPLOADS = ['mcp__linear__prepare_file_upload', 'mcp__linear__linear_app-prepare_file_upload']
    const WITH_UPLOAD = [...UNLINKED, ...LINEAR, ...UPLOADS]
    const IMAGE = { filename: 'screenshot.png', contentType: 'image/png', size: 4096 }

    it('admits prepare_file_upload, by its bare and prefixed names, beside its own reads to a Linear worker that does not split, and its subagent', async () => {
      await start(WITH_UPLOAD)
      await subagent('plain-child', `worker-${tickets.plain}`)
      for (const id of [`worker-${tickets.plain}`, 'plain-child']) {
        expect(allowed(id)).toEqual(['read', 'bash', 'mcp__searxng__web_search', 'mcp__context7__query_docs', ...OWN_READS, ...UPLOADS])
        expect(UPLOADS.map(name => call(id, name, IMAGE))).toEqual([undefined, undefined])
        expect(NOT_OWN.map(name => call(id, name, { parentId: 'ROU-592' }))).toEqual(NOT_OWN.map(denied))
      }
    })

    it('admits the six split tools and prepare_file_upload to a split worker', async () => {
      await start(WITH_UPLOAD)
      const worker = `worker-${tickets.split}`
      expect(allowed(worker).filter(name => name.startsWith('mcp__linear__'))).toEqual([...LINEAR.slice(0, 6), ...UPLOADS])
      expect(UPLOADS.map(name => call(worker, name, IMAGE))).toEqual([undefined, undefined])
    })

    it('refuses prepare_file_upload to a GitHub worker, its subagent and the main Session', async () => {
      await start(WITH_UPLOAD)
      await subagent('github-child', `worker-${tickets.github}`)
      for (const id of [`worker-${tickets.github}`, 'github-child', h!.runtime.masterId]) {
        expect(allowed(id).some(name => name.startsWith('mcp__linear__'))).toBe(false)
        expect(UPLOADS.map(name => call(id, name, IMAGE))).toEqual(UPLOADS.map(denied))
      }
    })

    it('accepts PNG, JPEG and WebP images up to 10 MiB with a plain file name, and refuses anything else', async () => {
      await start(WITH_UPLOAD)
      const worker = `worker-${tickets.plain}`
      for (const name of UPLOADS) {
        const upload = (args: Record<string, unknown> | undefined) => call(worker, name, args === undefined ? undefined : { ...IMAGE, ...args })
        for (const contentType of ['image/png', 'image/jpeg', 'image/webp']) expect(upload({ contentType })).toBeUndefined()
        for (const size of [1, 10 * 1024 * 1024]) expect(upload({ size })).toBeUndefined()
        for (const filename of ['a'.repeat(200), ' shot one.png']) expect(upload({ filename })).toBeUndefined()
        for (const contentType of ['image/svg+xml', 'application/pdf', 'IMAGE/PNG', 7]) expect(upload({ contentType })).toBe(UPLOAD_TYPE)
        for (const size of [0, -1, 10 * 1024 * 1024 + 1, 1.5, '4096', Number.NaN]) expect(upload({ size })).toBe(UPLOAD_SIZE)
        for (const filename of ['', ' ', ' \t\n', 'a'.repeat(201), '../shot.png', 'dir/shot.png', 'dir\\shot.png', 'shot\0.png', 42]) expect(upload({ filename })).toBe(UPLOAD_NAME)
        expect(upload(undefined)).toBe(UPLOAD_TYPE)
      }
    })
  })

  it('says so when a Session runs under a PTC tool registry, whose only entry leaves it no tools', async () => {
    await start(['run_code'])
    const worker = `worker-${tickets.split}`
    expect(allowed(worker)).toEqual([])
    expect(stderr.filter(line => line.includes(worker))).toContainEqual(expect.stringContaining('runs under a PTC tool registry'))
  })

  it('keeps the previous mask when a rebuild fails, and rebuilds again on a later change', async () => {
    const tools = [...UNLINKED]
    await start(tools)
    const worker = `worker-${tickets.split}`
    const agentCtx = (h!.agents.get(worker) as unknown as { ctx: { emit: (event: 'tools/change') => void } }).ctx
    const restrict = vi.mocked(toolsOf(worker).restrict)
    const first = vi.fn()
    restrict.mockReset()
    tools.push('mcp__linear__get_issue')
    restrict.mockImplementationOnce(() => { throw new Error('unknown global tool') })
    expect(() => { agentCtx.emit('tools/change') }).not.toThrow()
    expect(restrict).toHaveBeenCalledTimes(1)
    expect(stderr).toContain(`dsh-superagent could not update the tools of ${worker}: Error: unknown global tool\n`)
    // DSH emits tools/change from inside restrict and dispose; a nested change neither recurses nor rebuilds twice.
    restrict.mockImplementation(() => { agentCtx.emit('tools/change'); return first })
    agentCtx.emit('tools/change')
    expect(restrict).toHaveBeenCalledTimes(2)
    expect(restrict.mock.calls.at(-1)![0].allow).toEqual(['read', 'bash', 'mcp__searxng__web_search', 'mcp__context7__query_docs', 'mcp__linear__get_issue'])
    tools.push('mcp__linear__save_issue')
    agentCtx.emit('tools/change')
    expect(restrict).toHaveBeenCalledTimes(3)
    expect(first).toHaveBeenCalledTimes(1)
  })
})
