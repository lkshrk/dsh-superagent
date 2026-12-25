/** Scoped runtime context exposed to each Source kind, isolating Sources from direct Store or Engine access. */
import { ticketStage, type EngineForSources, type ReceiveResult, type Trigger } from '../core/index.ts'
import { allowedSender } from '../policy.ts'
import type { Deployment } from '../deployment.ts'
import type { Commands } from '../infra/commands.ts'
import type { SetupProblem } from '../setup.ts'
import type { Health, SourceContext } from '../sources/host.ts'
import type { SourceRegistry } from '../sources/registry.ts'
import type { Outbox } from './outbox.ts'
import type { Store } from './store.ts'

export interface SourceContextDeps {
  readonly store: Pick<Store, 'atomic' | 'get' | 'set' | 'delete' | 'keys' | 'threads' | 'tickets' | 'triggers' | 'read' | 'settings'>
  readonly outbox: Pick<Outbox, 'send'>
  readonly engine: Pick<EngineForSources, 'bindThread' | 'attachThread' | 'threadClosed' | 'issueClosed'>
  readonly commands: Commands
  readonly sources: SourceRegistry
  /** Throws when accessed before initial setup completes. */
  readonly deployment: Deployment
  readonly ready: Promise<void>
  configured(): boolean
  /** The host's HealthBoard entries as they stand now. */
  health(): Readonly<Record<string, Health>>
  /** Ids of the tickets whose launch waits for a worker slot, next to start first. */
  queue(): string[]
  /** Setup problem whose `place` matches the Source kind receives it on `context.problem`. */
  readonly setupProblem?: SetupProblem | undefined
  /** Why setup found no Feishu bot even though the Feishu Source names a CLI. */
  readonly feishuProblem?: SetupProblem | undefined
  /** Hands a Trigger to the Engine and schedules the pass that assesses it. */
  receive(trigger: Trigger): ReceiveResult | Promise<ReceiveResult>
}

/**
 * Builds the context for one Source kind. Health reports are restricted to entries declared by the kind and
 * bound to the active registration, becoming no-ops once unregistered.
 */
export function sourceContextOf(deps: SourceContextDeps, kind: { kind: string; health: readonly string[] }): SourceContext {
  const { store } = deps
  const health = deps.sources.healthEntries(kind.health)
  return {
    get deployment() { return deps.deployment },
    commands: deps.commands,
    ready: deps.ready,
    configured: () => deps.configured(),
    get problem() { return [deps.feishuProblem, deps.setupProblem].find(problem => problem?.place === kind.kind) },
    config: <C extends Record<string, unknown>>(id: string) => {
      const instance = deps.sources.instance<C>(id)
      return instance?.enabled ? instance.config : undefined
    },
    receive: trigger => deps.receive(trigger),
    admits: actor => actor.human && allowedSender(store.settings(), { source: kind.kind, id: actor.id }) !== undefined,
    atomic: work => store.atomic(work),
    state: {
      get: name => store.get(name),
      set: (name, value) => { if (value === undefined) store.delete(name); else store.set(name, value) },
      keys: prefix => store.keys(prefix),
    },
    threads: {
      get: key => store.threads.get(key),
      subscribed: source => store.read.subscribedThreads(source),
      describe: (key, description) => store.threads.describe(key, description),
      patch: (key, meta) => { store.threads.patchMeta(key, meta) },
    },
    tickets: {
      get: id => store.tickets.get(id),
      open: () => store.tickets.open(),
      changed: (after, limit) => {
        const items = store.read.changedTickets(after, Math.min(500, Math.max(1, Math.trunc(limit) || 1))).map(ticket => ({ ticket, stage: ticketStage(ticket) }))
        const last = items.at(-1)?.ticket
        return { items, next: last ? { at: last.updatedAt, id: last.id } : after }
      },
      queue: () => deps.queue(),
      bindThread: (id, thread, own) => { deps.engine.bindThread(id, thread, own) },
      attachThread: (id, thread) => { deps.engine.attachThread(id, thread) },
      threadClosed: (thread, outcome, at) => { deps.engine.threadClosed(thread, outcome, at) },
      issueClosed: (id, at) => { deps.engine.issueClosed(id, at) },
    },
    triggers: { get: id => store.triggers.get(id), latest: thread => store.read.threadTriggers(thread, 1)[0] },
    health: () => {
      const view = Object.entries(deps.health()).map(([name, entry]) =>
        [name, Object.freeze({ ...entry, ...entry.values ? { values: Object.freeze({ ...entry.values }) } : {} })] as const)
      return Object.freeze(Object.fromEntries(view))
    },
    notify: message => { deps.outbox.send(message) },
    report: (entry, value) => {
      if (!kind.health.includes(entry)) throw new Error(`The ${kind.kind} Source has no health entry ${entry}`)
      health.get(entry)?.set(value)
    },
  }
}
