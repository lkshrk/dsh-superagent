import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { feishu, startRuntime, type Host } from './fixtures/host.ts'

const lines: string[] = []
let h: Host | undefined
beforeEach(() => { lines.length = 0 })
afterEach(async () => { vi.useRealTimers(); await h?.stop(); h = undefined })

const captureLog = () => { vi.spyOn(process.stderr, 'write').mockImplementation(chunk => { lines.push(String(chunk).trimEnd()); return true }) }
const start = async (getSandboxStatus?: (id: string) => Promise<unknown>) => {
  h = await startRuntime(undefined, getSandboxStatus ? { services: { sandboxManager: { getSandboxStatus } } } : {})
  captureLog()
  return h
}
/** A worker of CIV-392 whose turn runs. */
async function worker(host: Host) {
  const trigger = { ...feishu('1', 'SECRET-REQUEST'), meta: { ...feishu('1', '').meta, identifier: 'CIV-392' } }
  const { ticket, sessionId } = await host.acceptedTicket(trigger)
  host.runtime.store.triggers.save({ ...trigger, source: 'linear' })
  return { id: ticket.id, sessionId, name: `dsh-superagent ticket CIV-392 (${ticket.id})` }
}
const tool = (host: Host, session: object, type: string, data: unknown) => { host.ctx.emit('session/event', session as never, { type, data } as never) }
const call = (host: Host, session: object, callId: string, name: string) => { tool(host, session, 'tool/call', { callId, name, arguments: '{"command":"SECRET-COMMAND"}' }) }
const result = (host: Host, session: object, toolCallId: string) => { tool(host, session, 'tool/result', { message: { toolCallId, content: 'SECRET-OUTPUT' } }) }

describe('ticket log', () => {
  it('logs that a ticket is queued and started once each, with the load of its repository', async () => {
    const host = await start()
    const { ticket } = await host.acceptedTicket(feishu('1', 'fix it'))
    expect(lines.filter(line => line.includes(ticket.id) && line.includes('load:'))).toEqual([
      `dsh-superagent ticket ${ticket.id} in acme/widgets is queued; load: acme/widgets 0 running, 1 queued`,
      `dsh-superagent ticket ${ticket.id} in acme/widgets started; load: acme/widgets 1 running, 0 queued`])
  })
  it('counts tickets that wait for a slot', async () => {
    const host = await start()
    const settings = host.runtime.store.settings()
    host.runtime.store.saveSettings({ ...settings, executor: { ...settings.executor, maxWorkers: 1 } })
    await host.acceptedTicket(feishu('1', 'one'))
    await host.acceptedTicket(feishu('2', 'two'))
    await host.runtime.ticketLog.beat()
    expect(lines.at(-1)).toBe('dsh-superagent load: acme/widgets 1 running, 1 queued')
  })
  it('logs a question, a hand-back and the end by the issue identifier, without their text', async () => {
    const host = await start()
    const { sessionId, name } = await worker(host)
    lines.length = 0
    const report = (args: object) => host.runTool(sessionId, 'orchestrator_report', { summary: 'SECRET-SUMMARY', ...args })
    await report({ state: 'progress' })
    expect(lines).toEqual([])
    await report({ state: 'progress', human_action: 'SECRET-QUESTION?' })
    await report({ state: 'progress', human_action: 'SECRET-QUESTION?' })
    await report({ state: 'progress', human_action: null })
    await report({ state: 'progress', human_action: 'SECRET-OTHER?', default_action: 'SECRET-DEFAULT' })
    await report({ state: 'blocked' })
    await report({ state: 'ready' })
    expect(lines.map(line => line.split(';')[0])).toEqual([`${name} in acme/widgets asks a person a question`,
      `${name} in acme/widgets asks a person a question and goes on with its default`,
      `${name} in acme/widgets handed back: blocked`, `${name} in acme/widgets handed back: ready`, `${name} in acme/widgets ended: completed`,
      expect.stringMatching(/ in acme\/widgets summary: outcome=completed queued_s=\d+ total_s=\d+ assignments=\d+ human_messages=\d+ pulls=0$/)])
    expect(lines.join('\n')).not.toContain('SECRET')
  })
  it('says every five minutes what a running worker and its subagents do', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] })
    const host = await start()
    const { sessionId, name } = await worker(host)
    const session = host.agents.get(sessionId) as unknown as { session: object }
    lines.length = 0
    call(host, session.session, 'a', 'read')
    result(host, session.session, 'a')
    call(host, session.session, 'b', 'bash')
    call(host, { id: 'child', header: { parentSession: sessionId } }, 'c', 'grep')
    call(host, session.session, 'd', 'bad\nname')
    host.jobs.run(sessionId, 'SECRET-COMMAND')
    await vi.advanceTimersByTimeAsync(5 * 60_000)
    await vi.waitFor(() => { expect(lines).toHaveLength(2) })
    expect(lines).toEqual([expect.stringMatching(/: working; last tool call [45]m\d+s ago; running bash, an unknown tool, grep; background jobs: 1$/),
      'dsh-superagent load: acme/widgets 1 running, 0 queued'])
    expect(lines[0]).toContain(name)
    lines.length = 0
    tool(host, session.session, 'turn/end', { turn: 1 })
    result(host, { id: 'child', header: { parentSession: sessionId } }, 'c')
    await host.runtime.ticketLog.beat()
    expect(lines[0]).toContain('running no tool')
  })
  it('names the sandbox once dsh-yawn has one, and again when it changes', async () => {
    let sandboxId: string | undefined
    const status = vi.fn(async (_id: string) => sandboxId ? { sandbox: { sandboxId } } : { phase: 'starting' })
    const host = await start(status)
    const { sessionId, name } = await worker(host)
    const { session } = host.agents.get(sessionId) as unknown as { session: object }
    const named = () => lines.filter(line => line.includes('runs in sandbox'))
    result(host, session, 'a')
    await new Promise(resolve => { setTimeout(resolve) })
    expect(named()).toEqual([])
    sandboxId = 'pool-abc'
    result(host, session, 'b')
    await vi.waitFor(() => { expect(named()).toEqual([`${name} in acme/widgets runs in sandbox pool-abc`]) })
    expect(status).toHaveBeenLastCalledWith(sessionId)
    result(host, session, 'c')
    expect(status).toHaveBeenCalledTimes(2)
    sandboxId = 'pool-def'
    await host.runtime.ticketLog.beat()
    await host.runtime.ticketLog.beat()
    expect(named()).toHaveLength(2)
    expect(lines.some(line => line.endsWith('; sandbox pool-def'))).toBe(true)
  })
  it('goes on when the sandbox cannot be read', async () => {
    const host = await start(async () => { throw new Error('offline') })
    const { id } = await worker(host)
    await host.runtime.ticketLog.beat()
    expect(lines).toContain(`dsh-superagent could not read the sandbox of ticket ${id}: Error: offline`)
    expect(lines.some(line => line.includes('running no tool'))).toBe(true)
  })
  it('logs only that the sandbox stopped being readable and that it is readable again', async () => {
    let failing = true
    const host = await start(async () => { if (failing) throw new Error('offline'); return { phase: 'starting' } })
    const { id, sessionId, name } = await worker(host)
    const { session } = host.agents.get(sessionId) as unknown as { session: object }
    const read = async () => { result(host, session, 'a'); await new Promise(resolve => { setTimeout(resolve) }) }
    const about = () => lines.filter(line => line.includes('read the sandbox'))
    const broken = `dsh-superagent could not read the sandbox of ticket ${id}: Error: offline`
    const again = `${name} in acme/widgets can read the sandbox again`
    for (let n = 0; n < 5; n++) await read()
    expect(about()).toEqual([broken])
    failing = false
    for (let n = 0; n < 5; n++) await read()
    expect(about()).toEqual([broken, again])
    failing = true
    await read()
    expect(about()).toEqual([broken, again, broken])
  })
  it.each(['answers', 'fails'])('stays quiet when the runtime stops before the sandbox read %s', async how => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
    let settle = () => { /* set by the read */ }
    const status = vi.fn(() => new Promise((resolve, reject) => {
      settle = () => { if (how === 'answers') resolve({ sandbox: { sandboxId: 'pool-abc' } }); else reject(new Error('offline')) }
    }))
    const rejected = vi.fn()
    process.on('unhandledRejection', rejected)
    try {
      const host = await start(status)
      await worker(host)
      await vi.advanceTimersByTimeAsync(5 * 60_000)
      expect(status).toHaveBeenCalled()
      await host.stop()
      h = undefined
      lines.length = 0
      // host.stop() restored the capture of stderr.
      captureLog()
      settle()
      await new Promise(resolve => { setTimeout(resolve, 20) })
      expect(rejected).not.toHaveBeenCalled()
      expect(lines).toEqual([])
    } finally { process.off('unhandledRejection', rejected); vi.restoreAllMocks() }
  })
  it('logs a heartbeat that failed', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
    const host = await start()
    vi.spyOn(host.runtime.ticketLog, 'beat').mockRejectedValue(new Error('broken'))
    await vi.advanceTimersByTimeAsync(5 * 60_000)
    expect(lines).toContain('dsh-superagent could not log what the workers do: Error: broken')
  })
})
