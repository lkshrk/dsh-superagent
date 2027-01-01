import { afterEach, expect, it, vi } from 'vitest'
import { Commands } from '../src/infra/commands.ts'
import { ticketSummary } from '../src/app/ticket-log.ts'
import { feishu, startRuntime, type Host } from './fixtures/host.ts'

let h: Host | undefined
afterEach(async () => { await h?.stop(); h = undefined; vi.restoreAllMocks() })

const check = (status: string, conclusion: string | null = null) => ({ name: 'test', status, conclusion })
/** A worker whose ticket opened PR 7, which has `checks` on its head commit. */
async function worker(checks: { runs: object[]; state?: string }) {
  h = await startRuntime()
  const host = h
  const { ticket, sessionId } = await host.acceptedTicket(feishu('1', 'fix it'))
  host.runtime.engine.bindThread(ticket.id, { source: 'github', id: '7' }, true)
  const read: string[] = []
  vi.spyOn(Commands.prototype, 'gh').mockImplementation(async args => {
    const path = String(args.find(arg => arg.startsWith('repos/')) ?? args[1])
    read.push(path)
    if (path.includes('/check-runs')) return [{ check_runs: checks.runs }]
    if (path.includes('/statuses')) return []
    return { state: checks.state ?? 'open', html_url: 'https://github.com/acme/widgets/pull/7', user: { login: 'agent-bot' }, labels: [], head: { sha: 'abcdef1234', ref: 'x', repo: null } }
  })
  const ready = (args: object = {}) => host.runTool(sessionId, 'orchestrator_report', { state: 'ready', summary: 'Done.', ...args })
  const reported = () => host.runtime.store.tickets.get(ticket.id)!.assignments.at(-1)!.report
  return { host, sessionId, ready, reported, read, checks }
}

it('refuses a ready report while a check of the head commit runs, and takes it once they passed', async () => {
  const w = await worker({ runs: [check('completed', 'success'), check('in_progress')] })
  await expect(w.ready()).rejects.toThrow('PR #7 at abcdef1: 1 still running')
  expect(w.reported()).toBeUndefined()
  w.checks.runs = [check('completed', 'success'), check('completed', 'skipped')]
  await w.ready()
  expect(w.reported()).toMatchObject({ state: 'ready', summary: 'Done.' })
  expect(w.read.some(path => path.includes('commits/abcdef1234/check-runs'))).toBe(true)
})
it('refuses a ready report on failed checks unless the worker says why they are no fault of its work, which the report keeps', async () => {
  const w = await worker({ runs: [check('completed', 'failure')] })
  await expect(w.ready()).rejects.toThrow('PR #7 at abcdef1: 1 failed')
  await w.ready({ ci_exception: 'The base branch fails the same test.' })
  expect(w.reported()).toMatchObject({ state: 'ready', summary: 'Done.\n\nReady despite CI: The base branch fails the same test.' })
})
it('takes a ready report of a pull request without checks or one that ended, and any other report at once', async () => {
  const none = await worker({ runs: [] })
  await none.ready()
  expect(none.reported()).toMatchObject({ state: 'ready' })
  await none.host.stop()
  const ended = await worker({ runs: [check('in_progress')], state: 'closed' })
  await ended.ready()
  expect(ended.reported()).toMatchObject({ state: 'ready' })
  await ended.host.stop()
  const running = await worker({ runs: [check('in_progress')] })
  await running.host.runTool(running.sessionId, 'orchestrator_report', { state: 'progress', summary: 'CI runs.' })
  expect(running.reported()).toMatchObject({ state: 'progress' })
  expect(running.read).toEqual([])
})
it('sums an ended ticket up in numbers', () => {
  const at = (minute: number) => `2026-12-01T10:${String(minute).padStart(2, '0')}:00.000Z`
  const input = (human: boolean) => ({ kind: 'trigger', triggerId: 't', at: at(0), ...human ? { human } : {} })
  expect(ticketSummary({ assignments: [{ id: 'a', state: 'ended', createdAt: at(0), startedAt: at(2) }, { id: 'b', state: 'ended', createdAt: at(20) }],
    inputs: [input(true), input(true), input(false)], follows: [{ thread: 'github:7', own: true }, { thread: 'github:3' }],
    ended: { at: at(30), by: 'thread', outcome: 'merged' } } as never)).toBe('outcome=merged queued_s=120 total_s=1800 assignments=2 human_messages=2 pulls=1')
  expect(ticketSummary({ assignments: [], inputs: [], ended: { at: at(1), by: 'person', outcome: 'stopped' } } as never))
    .toBe('outcome=stopped queued_s=none total_s=none assignments=0 human_messages=0 pulls=0')
})
