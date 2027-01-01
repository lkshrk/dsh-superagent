/** Operator log lines about tickets: queued, started, asked, handed back and ended ones, their sandboxes, and a heartbeat of each running worker. */
import type { Context } from '@deepseek-ai/cordis'
import type { Session, SessionId } from '@deepseek-ai/dsh-session'
import { liveTicket, ticketStage, type DomainEvent, type Ticket } from '../core/index.ts'
import { runningJobs, until } from '../executor/background.ts'
import { sourceTrigger, ticketOfSession, workerSessionId, type DshExecutor } from '../executor/dsh.ts'
import { ticketRepository } from '../sources/github-pull.ts'
import { report } from './report.ts'
import type { Store } from './store.ts'

const HEARTBEAT_MS = 5 * 60_000
const SANDBOX_READ_MS = 10_000
/** A model writes the tool names, so one goes into a line only in this form. */
const TOOL_NAME = /^[\w.-]{1,100}$/

/** What dsh-yawn's `sandboxManager` tells about a Session's sandbox; its Kubernetes backend names the pod like the sandbox. */
interface SandboxStatus { getSandboxStatus?(sessionId: string): Promise<{ sandbox?: { sandboxId?: string } }> }

export interface TicketLogHost {
  readonly context: Context
  readonly store: Pick<Store, 'tickets' | 'triggers' | 'afterCommit'>
  readonly executor: Pick<DshExecutor, 'holdsSlot'>
  /** The GitHub Source's primary repository, which tickets that name none work in. */
  repository(): string
}

/** What a live ticket's worker was last seen doing. Tool calls are kept by Session and call id, with the tool's name. */
interface Activity { calls: Map<string, Map<string, string>>; lastCall?: number; started?: string; sandbox?: string; unreadable?: boolean; locating?: Promise<void> }

/** The name people know a ticket's request by: its Linear issue, or its GitHub Issue or pull request. */
export function ticketIdentifier(host: Pick<TicketLogHost, 'store' | 'repository'>, ticket: Ticket): string | undefined {
  const origin = sourceTrigger(host, ticket)
  if (origin?.source === 'linear') return typeof origin.meta.identifier === 'string' && origin.meta.identifier ? origin.meta.identifier : undefined
  return origin?.source === 'github' && typeof origin.meta.number === 'number'
    ? `${ticketRepository(ticket, origin) ?? host.repository()}#${origin.meta.number}` : undefined
}

/** An ended ticket in numbers, in whole seconds, as `key=value` pairs that a log query can read. */
export function ticketSummary({ assignments, inputs, follows, ended }: Pick<Ticket, 'assignments' | 'inputs' | 'follows' | 'ended'>): string {
  const first = assignments[0], started = assignments.find(assignment => assignment.startedAt)?.startedAt
  const seconds = (from?: string, to?: string) => from && to ? Math.max(0, Math.round((Date.parse(to) - Date.parse(from)) / 1000)) : 'none'
  return [`outcome=${ended?.outcome ?? 'none'}`, `queued_s=${seconds(first?.createdAt, started)}`, `total_s=${seconds(first?.createdAt, ended?.at)}`,
    `assignments=${assignments.length}`, `human_messages=${inputs.filter(input => input.kind === 'trigger' && input.human && !input.context).length}`,
    `pulls=${(follows ?? []).filter(follow => follow.own).length}`].join(' ')
}

/** Writes no text of a message, question, command or tool result: only names, states, counts and times. */
export class TicketLog {
  private readonly activities = new Map<string, Activity>()
  private readonly disposers: (() => void)[] = []
  constructor(private readonly host: TicketLogHost) {}

  /** Follows the workers' tool calls and starts the heartbeat. Call once at startup. */
  install(): void {
    const ctx = this.host.context
    this.disposers.push(ctx.on('session/event', (session, event) => {
      if (event.type !== 'tool/call' && event.type !== 'tool/result' && event.type !== 'turn/end') return
      const ticketId = this.ticketOf(session)
      const ticket = ticketId === undefined ? undefined : this.host.store.tickets.get(ticketId)
      if (!ticket || !liveTicket(ticket)) return
      const activity = this.activity(ticket.id)
      if (event.type === 'turn/end') { activity.calls.delete(session.id); return }
      if (event.type === 'tool/result') {
        activity.calls.get(session.id)?.delete(event.data.message.toolCallId)
        if (!activity.sandbox) void this.locate(ticket.id)
        return
      }
      const calls = activity.calls.get(session.id) ?? new Map<string, string>()
      activity.calls.set(session.id, calls.set(event.data.callId, TOOL_NAME.test(event.data.name) ? event.data.name : 'an unknown tool'))
      activity.lastCall = Date.now()
    }))
    const timer = setInterval(() => {
      this.beat().catch((error: unknown) => {
        if (this.disposers.length) report(ctx, 'warn', 'dsh-superagent could not log what the workers do: %s', String(error))
      })
    }, HEARTBEAT_MS)
    timer.unref?.()
    this.disposers.push(() => { clearInterval(timer) })
  }
  dispose(): void { for (const dispose of this.disposers.splice(0)) dispose() }

  /** Logs a ticket's domain event once its transaction committed. */
  event(event: DomainEvent): void { this.host.store.afterCommit(() => { this.record(event) }) }
  private record(event: DomainEvent): void {
    if (event.type === 'assignment.queued') this.line(event.data.ticketId, 'is queued')
    else if (event.type === 'assignment.started') {
      const activity = this.activity(event.data.ticketId)
      if (activity.started === event.data.assignmentId) return
      activity.started = event.data.assignmentId
      this.line(event.data.ticketId, 'started')
    } else if (event.type === 'ticket.reported') {
      const { ticketId, state, asked } = event.data
      if (asked) this.line(ticketId, `asks a person a question${asked === 'continues' ? ' and goes on with its default' : ''}`)
      if (state === 'ready' || state === 'blocked' || state === 'failed') this.line(ticketId, `handed back: ${state}`)
      else if (state === 'waiting' && !asked) this.line(ticketId, 'waits for a message')
    } else if (event.type === 'ticket.ended') {
      this.line(event.data.ticketId, `ended: ${event.data.outcome}`)
      const ticket = this.host.store.tickets.get(event.data.ticketId)
      if (ticket) this.line(ticket.id, `summary: ${ticketSummary(ticket)}`, false)
      this.activities.delete(event.data.ticketId)
    }
  }

  /** Logs what each worker that holds a slot is doing, and the load. */
  async beat(): Promise<void> {
    const running = this.host.store.tickets.open().filter(ticket => this.host.executor.holdsSlot(ticket))
    await Promise.all(running.map(async ({ id }) => {
      await this.locate(id)
      if (!this.disposers.length) return
      const ticket = this.host.store.tickets.get(id)
      if (!ticket || !liveTicket(ticket)) return
      const { calls, lastCall, sandbox } = this.activity(id)
      const stage = ticketStage(ticket), action = 'action' in stage && stage.action ? `/${stage.action}` : ''
      const tools = [...new Set([...calls.values()].flatMap(names => [...names.values()]))]
      const jobs = runningJobs(this.host.context, workerSessionId(id)).length
      this.write('%s: %s; %s; running %s%s%s', this.name(ticket), stage.stage + action,
        lastCall === undefined ? 'no tool call since dsh-superagent started' : `last tool call ${elapsed(Date.now() - lastCall)} ago`,
        tools.join(', ') || 'no tool', jobs ? `; background jobs: ${jobs}` : '', sandbox ? `; sandbox ${sandbox}` : '')
    }))
    if (!this.disposers.length) return
    const load = this.load()
    if (load) this.write('load: %s', load)
  }

  private activity(ticketId: string): Activity {
    let activity = this.activities.get(ticketId)
    if (!activity) this.activities.set(ticketId, activity = { calls: new Map() })
    return activity
  }
  /** The ticket whose worker, or a subagent below it, a Session is. */
  private ticketOf(session: Session): string | undefined {
    let id: string | undefined = session.id, parent: string | undefined = session.header?.parentSession
    for (let depth = 0; id !== undefined && depth < 8; depth++) {
      const ticketId = ticketOfSession(id)
      if (ticketId !== undefined) return ticketId
      id = parent
      parent = id === undefined ? undefined : this.host.context.agents.get(id as SessionId)?.session.header?.parentSession
    }
    return undefined
  }
  /** Looks up a worker's sandbox, which dsh-yawn creates at its first tool call that needs one, and logs a new one. */
  private locate(ticketId: string): Promise<void> {
    const manager = this.host.context.get('sandboxManager') as SandboxStatus | undefined
    if (!manager?.getSandboxStatus) return Promise.resolve()
    const activity = this.activity(ticketId)
    return activity.locating ??= until(manager.getSandboxStatus(workerSessionId(ticketId)), undefined, SANDBOX_READ_MS).then(status => {
      if (!status || !this.disposers.length) return
      if (activity.unreadable) this.line(ticketId, 'can read the sandbox again', false)
      activity.unreadable = false
      const sandbox = status.sandbox?.sandboxId
      if (!sandbox || sandbox === activity.sandbox) return
      activity.sandbox = sandbox
      this.line(ticketId, `runs in sandbox ${sandbox}`, false)
    }).catch((error: unknown) => {
      if (activity.unreadable || !this.disposers.length) return
      activity.unreadable = true
      report(this.host.context, 'warn', 'dsh-superagent could not read the sandbox of ticket %s: %s', ticketId, String(error))
    }).finally(() => { delete activity.locating })
  }
  /** Running and queued tickets by repository. */
  private load(): string {
    const counts = new Map<string, { running: number; queued: number }>()
    for (const ticket of this.host.store.tickets.open()) {
      const running = this.host.executor.holdsSlot(ticket), stage = ticketStage(ticket)
      if (!running && !(stage.stage === 'working' && stage.action === 'queued')) continue
      const repository = this.repositoryOf(ticket), count = counts.get(repository) ?? { running: 0, queued: 0 }
      count[running ? 'running' : 'queued']++
      counts.set(repository, count)
    }
    return [...counts].sort(([a], [b]) => a.localeCompare(b)).map(([name, { running, queued }]) => `${name} ${running} running, ${queued} queued`).join('; ')
  }
  private repositoryOf(ticket: Ticket): string { return ticketRepository(ticket, sourceTrigger(this.host, ticket)) ?? this.host.repository() }
  private name(ticket: Ticket): string {
    const identifier = ticketIdentifier(this.host, ticket)
    return `ticket ${identifier ? `${identifier} (${ticket.id})` : ticket.id}`
  }
  private line(ticketId: string, what: string, counted = true): void {
    const ticket = this.host.store.tickets.get(ticketId)
    if (ticket) this.write('%s in %s %s%s', this.name(ticket), this.repositoryOf(ticket), what, counted ? `; load: ${this.load() || 'none'}` : '')
  }
  private write(message: string, ...args: unknown[]): void { report(this.host.context, 'info', `dsh-superagent ${message}`, ...args) }
}
const elapsed = (ms: number): string => { const seconds = Math.max(0, Math.floor(ms / 1000)); return `${Math.floor(seconds / 60)}m${seconds % 60}s` }
