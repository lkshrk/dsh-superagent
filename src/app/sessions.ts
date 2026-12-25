/** Lifecycle, prompt/tool/skill decoration, message delivery, and budget retry tracking for orchestrator and worker DSH sessions. */
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { MessageId } from '@deepseek-ai/dsh-llm'
import { scopeParentOf } from '@deepseek-ai/dsh-scope'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { dirname } from 'node:path'
import { z } from 'zod'
import { key, liveTicket, type Ticket, type Trigger } from '../core/index.ts'
import { mandateInstructions, sourceTrigger, ticketOfSession } from '../executor/dsh.ts'
import type { HealthEntry } from '../infra/health.ts'
import { AgentDelivery, messageId } from './delivery.ts'
import type { Effects } from './effects.ts'
import type { Variable } from './execution-environment.ts'
import { report } from './report.ts'
import { RetryHealth } from './retry-health.ts'
import { initializeRoleModel, workerModel } from './role-models.ts'
import { bundledSkills } from './skill-files.ts'
import { SKILL_PREFIX, teamSkill, type PromptVersion, type Prompts } from './prompts.ts'
import type { Store } from './store.ts'
import { KV } from '../kv.ts'
import type { RegisterTool, Tool } from './tools/tool.ts'

/** Host dependencies used by `Sessions`. */
export interface SessionsHost {
  /** DSH Cordis context: sessions, agents, persistence, and their events. */
  readonly context: Context
  readonly store: Pick<Store, 'tickets' | 'triggers' | 'settings' | 'get' | 'set' | 'keys'>
  readonly prompts: Pick<Prompts, 'current' | 'version' | 'compose' | 'skills'>
  readonly effects: Pick<Effects, 'enqueue' | 'handle' | 'idle' | 'pending'>
  /** The `models` health entry, which reports managed sessions waiting on a model-budget retry. */
  readonly health: HealthEntry
  readonly masterId: string
  readonly lifetime: AbortSignal
  /** Whether Sessions may run without DSH's permission presets, as their tools run in remote sandboxes. */
  readonly remoteWorkers?: boolean
  closing(): boolean
  /** Execution environment variables for `ticket`, rendered into its worker's system prompt. */
  environment(ticket: Ticket): Variable[]
  /** Tools to register on the main Session (`ticket === undefined`) or on `ticket`'s worker Session. */
  tools(agent: Agent, ticket?: Ticket): Tool[]
}

/**
 * What Sessions registered for an agent it decorated: the releases of its prompt section, tools and skill scope, the scope
 * its skills are registered in, and the skills of one prompt revision; for a worker's subagent, only its tool limits.
 */
interface SessionBinding { disposers: (() => void)[]; scope?: Context; skills?: { revision: number; dispose: () => void }; subagent?: true }

/** The agent presets Executor Sessions and the main Session are created with, which the bundle's patch defines. */
export const WORKER_PRESET = 'dsh-superagent-worker', ROUTER_PRESET = 'dsh-superagent-router'
declare module '@deepseek-ai/cordis' {
  interface Events {
    /** DSH's agent preset registry selected `agentPreset` for a Session. */
    'agent-preset/selected'(sessionId: string, agentPreset: string): void
  }
}
/**
 * The DSH tools an Executor Session works with: files, search, the shell and its jobs, the web, skills, its todo list and
 * subagents. It gets no other tool the profile has, whenever it was registered: none that asks or shows a person something,
 * changes the profile, schedules work or starts goals outside the worker slots, the pause and a person's hold, starts or
 * messages other Sessions, or edits documents.
 */
const WORK_TOOLS = ['read', 'write', 'edit', 'apply_patch', 'read_image', 'glob', 'grep', 'bash', 'pwsh', 'job_output', 'job_list', 'job_kill', 'web_search',
  'web_fetch', 'skill', 'todo_write', 'subagent', 'list_subagent_models', 'send_message', 'list_agents', 'interrupt_agent']
const MASTER_TOOLS = ['skill', 'bash', 'read', 'read_image', 'job_output', 'job_list', 'job_kill']
/** Main Session tools that change what the host runs; with `remoteWorkers` only the signed-in panel changes them. */
const PANEL_ONLY_TOOLS = ['orchestrator_settings_save', 'orchestrator_prompts_save']
/** Read-only MCP servers a worker may use with `remoteWorkers`, as tool name prefixes. */
const WORKER_MCP_PREFIXES = ['mcp__searxng__', 'mcp__context7__']
const workerMcp = (name: string): boolean => WORKER_MCP_PREFIXES.some(prefix => name.startsWith(prefix))
/** Linear's current tool that reads entities of any type, and the one that names their fields; both also stand for the older reads. */
const RETRIEVE_TOOL = 'RetrieveEntities'
const RETRIEVE_TOOLS = [RETRIEVE_TOOL, 'DescribeEntityTypes']
const CREATE_TOOL = 'CreateIssue'
/** The Linear MCP tools a worker splitting a Linear epic may use, by older and current name; `save_issue` and `CreateIssue` only create sub-issues of its epic. */
const SPLIT_LINEAR_TOOLS = ['get_issue', 'list_issues', 'list_comments', 'list_issue_labels', 'list_issue_statuses', 'save_issue',
  ...RETRIEVE_TOOLS, 'ListIssues', 'ListIssueLabels', CREATE_TOOL]
/** The Linear MCP tool any worker of a Linear ticket may use, to embed screenshots in its reply, by older and current name. */
const UPLOAD_LINEAR_TOOLS = ['prepare_file_upload', 'PrepareFileUpload']
/** The Linear MCP tools a worker of a Linear ticket that does not split may use to read its own issue, by the argument naming it. */
const OWN_ISSUE_TOOLS: ReadonlyMap<string, string> = new Map([['get_issue', 'id'], ['list_comments', 'issueId']])
/** The other parents `list_comments` takes, which an own-issue read must not name. */
const OTHER_COMMENT_PARENTS = ['projectId', 'initiativeId', 'documentId', 'milestoneId', 'statusUpdateId']
/** The Linear MCP tool a worker of a Linear ticket that does not split may use to read the documents its own issue links. */
const DOCUMENT_TOOL = 'get_document'
const DOCUMENT_ID = /^[0-9a-f]{12}$/i
/** How many linked documents of a Trigger count, as the Linear Source lists no more. */
const DOCUMENTS_LIMIT = 20
/** What `get_document` takes as its id: a document's URL, its `<slug>-<id>` or its bare id; group 1 is the id Linear resolves it by. */
const DOCUMENT_REFERENCE = /^(?:https:\/\/linear\.app\/[A-Za-z0-9_-]+\/document\/)?(?:[A-Za-z0-9-]*-)?([0-9A-Fa-f]{12})$/
/** A document's UUID, which Linear resolves before a slug and whose last group has the shape of a slug's id. */
const UUID_TAIL = /(?:^|\/)[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
/** LiteLLM's `linear_app` server names its tools `linear_app-<tool>`, which dsh-mcp-client keeps behind `mcp__linear__`. */
const LINEAR_TOOL = /^mcp__linear__(?:linear_app-)?([A-Za-z0-9_]+)$/
/** The Linear tool a public tool name stands for, such as `save_issue`. */
const linearTool = (name: string): string | undefined => LINEAR_TOOL.exec(name)?.[1]
/** The issue a ticket's origin Trigger names, by its Linear identifier and id, when that Trigger came from Linear. */
function linearIssue(trigger: Trigger | undefined): string[] | undefined {
  if (trigger?.source !== 'linear') return undefined
  return [trigger.meta.identifier, trigger.meta.issue].filter((value): value is string => typeof value === 'string' && value !== '')
}
/** The epic a ticket splits, by its Linear id and identifier, when its origin Trigger is a Linear epic in split mode. */
function splitEpic(trigger: Trigger | undefined): string[] | undefined {
  return trigger?.meta.mode === 'split' ? linearIssue(trigger) : undefined
}
/** The documents the issue of a ticket that does not split links, by the ids its origin Linear Trigger lists, in lower case. */
function linkedDocuments(trigger: Trigger | undefined): string[] {
  const documents = linearIssue(trigger)?.length && !splitEpic(trigger) ? trigger?.meta.documents : undefined
  if (!Array.isArray(documents)) return []
  return documents.slice(0, DOCUMENTS_LIMIT).filter((id): id is string => typeof id === 'string' && DOCUMENT_ID.test(id)).map(id => id.toLowerCase())
}
/** The Linear tools a worker may use by its ticket's origin Trigger: none unless it came from Linear. */
function admittedLinearTools(trigger: Trigger | undefined, epic: readonly string[] | undefined, own: readonly string[] | undefined,
  documents: readonly string[]): ReadonlySet<string> {
  if (trigger?.source !== 'linear') return new Set()
  const reads = !epic && own?.length ? [...OWN_ISSUE_TOOLS.keys(), ...RETRIEVE_TOOLS, ...documents.length ? [DOCUMENT_TOOL] : []] : []
  return new Set([...epic ? SPLIT_LINEAR_TOOLS : [], ...reads, ...UPLOAD_LINEAR_TOOLS])
}
const UPLOAD_TYPES = ['image/png', 'image/jpeg', 'image/webp']
const UPLOAD_MAX_BYTES = 10 * 1024 * 1024
const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value)
const names = (own: readonly string[], value: unknown): boolean => typeof value === 'string' && own.some(id => id.toLowerCase() === value.toLowerCase())
/** Refuses an upload for anything but a modest image with a plain file name, and for another issue than `issue`. */
const imageUploadOnly = (issue: readonly string[]) => ({ name, arguments: input }: { name: string; arguments: unknown }): string | undefined => {
  if (!UPLOAD_LINEAR_TOOLS.includes(linearTool(name) ?? '')) return undefined
  const { contentType, size, filename, issue: target } = (input ?? {}) as { contentType?: unknown; size?: unknown; filename?: unknown; issue?: unknown }
  if (typeof contentType !== 'string' || !UPLOAD_TYPES.includes(contentType)) return `Only ${UPLOAD_TYPES.join(', ')} uploads are allowed`
  if (typeof size !== 'number' || !Number.isInteger(size) || size < 1 || size > UPLOAD_MAX_BYTES) return 'Upload size must be a whole number of bytes from 1 to 10 MiB'
  if (typeof filename !== 'string' || filename.trim() === '' || filename.length > 200 || /[/\\\0]/.test(filename)) {
    return 'Upload filename must be 1 to 200 characters, not only blanks, without /, \\ or NUL'
  }
  if (target !== undefined && !(isRecord(target) && names(issue, target.id))) return `An upload may name only ${issue[0] ?? 'the ticket\'s issue'} as its issue; omit issue otherwise`
  return undefined
}
/** The fields of `CreateIssue` a new sub-issue may set, as the gateway's guard allows. */
const CREATE_FIELDS = new Set(['title', 'description', 'team', 'parent', 'project', 'milestone', 'cycle', 'labels', 'priority',
  'estimate', 'dueDate', 'links', 'relationships'])
/** The relations a new sub-issue may have; the others change an issue that exists. */
const CREATE_RELATIONS = new Set(['isRelatedTo', 'isBlocking', 'isBlockedBy'])
/** Lists whose entries belong to the entity read, so that selecting their fields reaches no other entity. */
const OWN_LISTS = new Set(['comments', 'replies'])
/** Whether a Linear field selection stays within the entity read: a nested `select` could follow a relation to any other. */
function staysWithin(selection: unknown): boolean {
  return selection === undefined || isRecord(selection) && Object.entries(selection).every(([field, value]) =>
    !isRecord(value) || value.select === undefined || OWN_LISTS.has(field) && staysWithin(value.select))
}
const NESTED_SELECT = 'A nested select is allowed on comments and their replies only, as it could read other entities; select other fields with true'
/** The links `RetrieveEntities` may name an entity by: Linear resolves a link to whatever it points at and ignores the type given. */
const ENTITY_LINKS: ReadonlyMap<unknown, RegExp> = new Map([
  ['Issue', /^https:\/\/linear\.app\/[A-Za-z0-9_-]+\/issue\/[A-Za-z][A-Za-z0-9]*-[0-9]+(?:\/[A-Za-z0-9_-]+)?$/],
  ['Document', /^https:\/\/linear\.app\/[A-Za-z0-9_-]+\/document\/[A-Za-z0-9_-]+$/],
])
const entityId = (type: unknown, id: string): boolean => /^[A-Za-z0-9_-]+$/.test(id) || !!ENTITY_LINKS.get(type)?.test(id)
const ENTITY_ID = 'entity id not allowed: pass the plain id, such as ABC-123, or a linear.app link of the requested type (Issue or Document) without query or fragment'
/** Refuses a `RetrieveEntities` call for an entity `readable` does not admit, and field selections that leave the entities read. */
function retrieveOnly(readable: (type: unknown, id: unknown) => boolean, types: readonly string[], reason: string) {
  return ({ name, arguments: input }: { name: string; arguments: unknown }): string | undefined => {
    const tool = linearTool(name)
    if (tool === 'ListIssues' || tool === 'ListIssueLabels') return staysWithin((input as { select?: unknown } | undefined)?.select) ? undefined : NESTED_SELECT
    if (tool !== RETRIEVE_TOOL) return undefined
    const { entities, selectByType, ...rest } = isRecord(input) ? input : {}
    if (!Array.isArray(entities) || !entities.length || Object.keys(rest).length) return reason
    if (entities.some(entity => isRecord(entity) && types.some(type => type === entity.type) && typeof entity.id === 'string' && !entityId(entity.type, entity.id))) return ENTITY_ID
    if (!entities.every(entity => isRecord(entity) && readable(entity.type, entity.id))) return reason
    if (selectByType === undefined) return undefined
    if (!isRecord(selectByType) || Object.keys(selectByType).some(type => !types.includes(type))) return reason
    return Object.values(selectByType).every(staysWithin) ? undefined : NESTED_SELECT
  }
}
/** Refuses a `save_issue` or `CreateIssue` call that updates an issue or creates one outside `epic`. */
function createUnder(epic: readonly string[]) {
  const label = epic[0] ?? 'the ticket\'s epic'
  const uuid = epic.find(id => UUID_TAIL.test(id))
  return ({ name, arguments: input }: { name: string; arguments: unknown }): string | undefined => {
    const refused = `Only sub-issues of ${label} may be created`
    if (linearTool(name) === CREATE_TOOL) {
      const { parent, relationships, ...rest } = isRecord(input) ? input : {}
      if (!isRecord(parent) || !uuid || !names([uuid], parent.id)) return `${refused}: pass {"id": "${uuid ?? 'its UUID'}"} as parent`
      const field = Object.keys(rest).find(key => !CREATE_FIELDS.has(key))
      if (field) return `${field} may not be set on a new sub-issue`
      const related = relationships === undefined || Array.isArray(relationships)
        && relationships.every(item => isRecord(item) && Object.keys(item).every(key => CREATE_RELATIONS.has(key)))
      return related ? undefined : `A new sub-issue may only have the relationships ${[...CREATE_RELATIONS].join(', ')}`
    }
    if (linearTool(name) !== 'save_issue') return undefined
    const args = (input ?? {}) as { id?: unknown; parentId?: unknown }
    if (args.id !== undefined) return `Only new sub-issues of ${label} may be created; updating an issue is refused`
    return names(epic, args.parentId) ? undefined : refused
  }
}
/** Refuses a `get_issue` or `list_comments` call that does not name `issue`. */
function ownIssueOnly(issue: readonly string[]) {
  const reason = `Only ${issue[0] ?? 'the ticket\'s issue'} may be read: pass its id or identifier as get_issue's id or list_comments' issueId`
  return ({ name, arguments: input }: { name: string; arguments: unknown }): string | undefined => {
    const field = OWN_ISSUE_TOOLS.get(linearTool(name) ?? '')
    if (field === undefined) return undefined
    const args = (input ?? {}) as Record<string, unknown>
    if (OTHER_COMMENT_PARENTS.some(parent => args[parent] !== undefined)) return reason
    return names(issue, args[field]) ? undefined : reason
  }
}
/** Whether `id` names one of `documents`. */
function namesDocument(documents: readonly string[], id: unknown): boolean {
  const named = typeof id === 'string' && !UUID_TAIL.test(id) ? DOCUMENT_REFERENCE.exec(id)?.[1]?.toLowerCase() : undefined
  return named !== undefined && documents.includes(named)
}
/** The `RetrieveEntities` guard of a worker that reads its own issue and the documents that issue links. */
function retrieveOwn(issue: readonly string[], documents: readonly string[]) {
  const label = issue[0] ?? 'the ticket\'s issue'
  return retrieveOnly((type, id) => type === 'Issue' ? names(issue, id) : type === 'Document' && namesDocument(documents, id), ['Issue', 'Document'],
    `Only the Issue ${label} and the Documents its description links may be read: pass entities with type and id, and optionally selectByType for those types`)
}
/** The `RetrieveEntities` guard of a worker that splits an epic: any issue, as before, and teams, which hold the issue statuses. */
const retrieveForSplit = retrieveOnly((type, id) => (type === 'Issue' || type === 'Team') && typeof id === 'string', ['Issue', 'Team'],
  'Only entities of type Issue and Team may be read: pass entities with type and id, and optionally selectByType for those types')
/** Refuses a `get_document` call that does not name one of `documents`, which `issue` links. */
function linkedDocumentsOnly(issue: readonly string[], documents: readonly string[]) {
  const reason = `Only documents the description of ${issue[0] ?? 'the ticket\'s issue'} links may be read: pass such a link, or the id it ends with, as get_document's id`
  return ({ name, arguments: input }: { name: string; arguments: unknown }): string | undefined => {
    if (linearTool(name) !== DOCUMENT_TOOL) return undefined
    const { id } = (input ?? {}) as { id?: unknown }
    return namesDocument(documents, id) ? undefined : reason
  }
}
/** Refuses tools outside `allowed`, including ones a host registers on each agent, which `restrict` cannot mask. */
const onlyTools = (allowed: ReadonlySet<string>, also: (name: string) => boolean = () => false) => ({ name }: { name: string }): string | undefined =>
  allowed.has(name) || also(name) ? undefined : `${name} is not available to dsh-superagent Sessions`
/** What the main Session is told when it would wait: what it waits for comes to it, and a waiting step holds back the next. */
const NO_WAIT = 'Reports, follow_up notices, new candidates and a background job\'s end with its output arrive by themselves as messages; '
  + 'end the turn instead of waiting for them.'
/** What a main Session under `standard` is told when its command would wait the shell's default. */
const DEFAULT_WAIT = 'This shell waits up to 60 seconds by default: pass timeoutMs of at most 30000, or run_in_background, '
  + 'as a waiting step holds back new candidates.'
/** `sleep` at a command position: the start, after ; & | ( { ! ` or a newline, or after a keyword or a command that runs it. */
const SLEEP = /(?:^|[;&|({!`\n]|\b(?:do|then|else|elif|if|while|until|time|exec|nohup|command|env)\s)\s*(?:\S*\/)?sleep\b/
/**
 * The main Session's guard: it refuses a bash command that runs sleep or asks to hold the step longer than 30 seconds, and a
 * job wait longer than 5 seconds. Under `standard`, as a main Session created before the router preset runs, the shell holds
 * a command 60 seconds and a job wait lasts 30 seconds by default, so a command needs a timeout or the background, and a
 * job wait its timeout; the router preset ends both after 5 seconds.
 */
function noWait({ name, arguments: input }: { name: string; arguments: unknown }, routed: () => boolean): string | undefined {
  const args = (input ?? {}) as { command?: unknown; timeoutMs?: unknown; run_in_background?: unknown; wait?: unknown; timeout_ms?: unknown }
  if (name === 'bash') {
    const sleeps = typeof args.command === 'string' && SLEEP.test(args.command)
    if (sleeps || typeof args.timeoutMs === 'number' && args.timeoutMs > 30_000) return NO_WAIT
    if (args.timeoutMs === undefined && args.run_in_background !== true && !routed()) return DEFAULT_WAIT
  }
  if (name === 'job_output' && args.wait === true && (typeof args.timeout_ms === 'number' ? args.timeout_ms > 5_000 : !routed())) return NO_WAIT
  return undefined
}

/**
 * Creates and decorates orchestrator and worker DSH `Agent` sessions with role models, system prompt sections from `Prompts`, runtime skills, and restricted tool sets.
 * `Runtime`, `DshExecutor`, `MasterAssessor`, `Settings`, and management routes/tools use it to ensure sessions, deliver deduplicated messages via `AgentDelivery`, and process ordered `relay` and `notice` effects.
 * Feeds session events into `RetryHealth` to report model budget waits on the `models` `HealthEntry`, and durably records which prompt revisions each session has worked under in `Store` (`KV.sessions.prompts`) to authorize prompt version reads.
 */
export class Sessions {
  private readonly agentDelivery: AgentDelivery
  /** Decorated agents mapped to their registered disposers and skill scope until the agent is disposed or `Sessions.dispose()` runs. */
  private readonly bindings = new Map<Agent, SessionBinding>()
  private readonly retryHealth = new RetryHealth()
  private readonly ctx: Context
  /** Registers ordered `relay` and `notice` effect handlers that deliver to the main Session. */
  constructor(private readonly host: SessionsHost) {
    this.ctx = host.context
    this.agentDelivery = new AgentDelivery(host.context)
    // Deliver relays and notices to the main Session in the order they were queued.
    host.effects.handle('relay', ({ text }, requestId) => this.prompt(host.masterId, requestId, text, 'steer'), { ordered: true })
    host.effects.handle('notice', ({ value, summary }, name) => this.inject(name, value, summary), { ordered: true })
  }
  /** Subscribes to host agent and session events so newly created sessions are decorated and model-budget retries are reflected in health. Call once at startup. */
  install(): void {
    const ctx = this.ctx
    ctx.on('agent/disposed', ({ agent }) => {
      this.release(agent)
      this.retryHealth.clear(agent.id); this.updateModelHealth()
    })
    ctx.on('session/event', (session, event) => {
      const agent = ctx.agents.get(session.id)
      const binding = agent && agent.session === session ? this.bindings.get(agent) : undefined
      if (!agent || !binding || binding.subagent) return
      this.retryHealth.observe(agent.id, event)
      this.updateModelHealth()
    })
    ctx.on('agent/created', async ({ agent }) => { await this.decorate(agent); return undefined })
    // Opening a Session in DSH's Web UI before its first turn may select the default preset for it: select ours again. After
    // its first turn DSH refuses any selection, which leaves it as it is.
    ctx.inject(['agentPresets'], child => {
      child.on('agent-preset/selected', (sessionId, preset) => {
        const ticketId = ticketOfSession(sessionId), agent = ctx.agents.get(sessionId as SessionId)
        const ours = sessionId === this.host.masterId ? ROUTER_PRESET : ticketId && this.host.store.tickets.get(ticketId) ? WORKER_PRESET : undefined
        if (!ours || preset === ours || !agent) return
        const presets = child.get('agentPresets') as { select(agent: Agent, preset: string): Promise<string> }
        presets.select(agent, ours).catch(() => {})
      })
    })
    ctx.on('agent/status', ({ agent, status }) => {
      if (status === 'idle' && !this.host.closing()) { this.retryHealth.clear(agent.id); this.updateModelHealth() }
    })
  }
  /** Resolves or creates a role's Session, seeds its model (a worker's by `labels`, read only when seeded), and decorates it. */
  async ensure(id: string, cwd: string, title: string, role: 'orchestrator' | 'worker', labels?: () => Promise<unknown>): Promise<Agent> {
    const ctx = this.ctx
    let result = await ctx.sessionController.resolveAgent(id as SessionId)
    if ('error' in result && result.error.code === 'session/not-found') {
      const workspace = await ctx.workspaceRegistry.create(cwd)
      // A Session keeps the preset it was created with, one of the bundle's own (cordis.patch.yml).
      await ctx.sessionController.create({ sessionId: id as SessionId, workspaceId: workspace.id,
        agentPreset: role === 'worker' ? WORKER_PRESET : ROUTER_PRESET })
      result = await ctx.sessionController.resolveAgent(id as SessionId)
    }
    if ('error' in result) throw result.error
    const settings = this.host.store.settings()
    const { executor } = settings
    await initializeRoleModel(ctx, result.agent, role === 'orchestrator' ? settings.eval.model
      : executor.modelRules.length ? async () => workerModel(executor, await labels?.()) : executor.model)
    await this.decorate(result.agent)
    const presets = ctx.get('permissionPresets')
    if (presets) presets.set(result.agent.session, 'danger-full-access')
    else if (!this.host.remoteWorkers) throw new Error('DSH\'s permission presets service is unavailable')
    await ctx.sessionController.rename({ sessionId: id as SessionId, title })
    return result.agent
  }
  /** Returns whether `sessionId` already holds the message delivered under `requestId`, or `false` if the session does not exist. */
  async holds(sessionId: string, requestId: string): Promise<boolean> {
    const result = await this.ctx.sessionController.resolveAgent(sessionId as SessionId)
    return !('error' in result) && await this.agentDelivery.holds(result.agent, key(requestId))
  }
  /** Deliver a message once per request id: to the next turn, the current one, or `inject`ed with its label without waking the agent. */
  async prompt(sessionId: string, requestId: string, text: string, mode: 'queue' | 'steer' | { inject: string }, authorize?: () => void,
    accepted?: () => void): Promise<void> {
    const result = await this.ctx.sessionController.resolveAgent(sessionId as SessionId)
    if ('error' in result) throw result.error
    await this.agentDelivery.send(result.agent, key(requestId), text, mode, this.host.lifetime, authorize, accepted)
  }
  /** The id of the message `prompt` delivers under `requestId`, which DSH's inbox events name it by. */
  promptedId(requestId: string): MessageId { return messageId(key(requestId)) }
  /** Enqueues a steering relay to the main Session; relays are durable and retried by `Effects` until delivered, at most once per `requestId`. */
  relay(requestId: string, text: string): void { this.host.effects.enqueue('relay', requestId, { text }) }
  /** Enqueues a durable background notice for injection into the main Session; a new notice with the same `name` replaces a still-waiting notice of that `name`. */
  notify(name: string, value: Record<string, unknown>, summary: string): void { this.host.effects.enqueue('notice', name, { value, summary }) }
  /** Waits for currently runnable `notice` effects to settle and returns `'injected'` if notice `name` has reached the main Session or `'pending'` if it is still queued. */
  async delivery(name: string): Promise<'injected' | 'pending'> {
    await this.host.effects.idle('notice')
    return this.host.effects.pending('notice', name) ? 'pending' : 'injected'
  }
  /** Injects a notice into the main Session without waking it; no-op if the main Session does not exist yet. */
  private async inject(name: string, value: Record<string, unknown>, summary: string): Promise<void> {
    const resolved = await this.ctx.sessionController.resolveAgent(this.host.masterId as SessionId)
    if ('error' in resolved) return
    // Deduplicate by notice name and payload hash so retries are idempotent while updated payloads still deliver.
    const text = JSON.stringify(value)
    await this.agentDelivery.send(resolved.agent, `notice:${name}:${key(text)}`, text, { inject: summary }, this.host.lifetime)
  }
  /** Returns the current prompt revision, the active prompt revision of each loaded Session, and whether the main Session still has a pending `'prompts'` notice. */
  status() {
    const { store, prompts, effects } = this.host
    const sessions = store.keys(KV.sessions.prompts).flatMap(name => {
      const sessionId = name.slice(KV.sessions.prompts.prefix.length), revision = store.get(name)?.at(-1)
      return this.ctx.agents.get(sessionId as SessionId) && revision !== undefined ? [{ sessionId, revision }] : []
    })
    return { revision: prompts.current().revision, sessions, notificationPending: effects.pending('notice', 'prompts') }
  }
  /** Returns the prompt version a Session runs under (the one bound on its latest model request, or the current version). */
  promptVersion(sessionId: string): PromptVersion {
    const revision = this.host.store.get(KV.sessions.prompts(sessionId))?.at(-1)
    return revision === undefined ? this.host.prompts.current() : this.host.prompts.version(revision)
  }
  /** Whether a Session is authorized to read `revision` (its active revision or any revision it previously ran under). */
  mayRead(sessionId: string, revision: number): boolean {
    return revision === this.promptVersion(sessionId).revision || (this.host.store.get(KV.sessions.prompts(sessionId)) ?? []).includes(revision)
  }
  /** Returns a tool registrar for `agent` that renders tool output as JSON text and attaches `output.image` as an image when present. */
  private registerTool(agent: Agent, binding: SessionBinding): RegisterTool {
    return (name, description, schema, execute) => {
      binding.disposers.push(agent.ctx.tools.register({ name, description, parameters: z.toJSONSchema(schema),
        output: { schema: { type: 'object', additionalProperties: true }, render: (_args, value) => {
          const text = { type: 'text' as const, text: JSON.stringify(value) }
          const image = value && typeof value === 'object' && 'image' in value ? (value as { image: never }).image : undefined
          return image ? [text, { type: 'image' as const, attachment: image }] : [text]
        } },
        execute: (args, execution) => execute(schema.parse(args), execution.signal) }))
    }
  }
  /** Returns `sessionId`'s active model-budget retry state (`{ model_retry }`) for status listings, or `{}` when not waiting on one. */
  modelRetry(sessionId: string | undefined) {
    const retry = sessionId ? this.retryHealth.get(sessionId) : undefined
    return retry ? { model_retry: retry } : {}
  }
  private updateModelHealth(): void {
    const retries = this.retryHealth.list()
    this.host.health.set(retries.length
      ? { state: 'error', detail: retries.slice(0, 5).map(item => `${item.sessionId}: ${item.provider} is over its model budget; retried ${item.attempts} times, waiting since ${item.since}; the model and retry policy are unchanged`).join('; ') + (retries.length > 5 ? `; ${retries.length - 5} more Sessions` : ''), at: retries.at(-1)!.lastAt }
      : { state: 'ready', detail: 'No managed Session is waiting on a model budget retry' })
  }
  private ticketOf(agent: Agent): Ticket | undefined {
    const ticketId = ticketOfSession(agent.id)
    return ticketId === undefined ? undefined : this.host.store.tickets.get(ticketId)
  }
  private async decorate(agent: Agent): Promise<void> {
    if (this.bindings.has(agent)) return
    const host = this.host
    const master = agent.id === host.masterId
    const ticket = master ? undefined : this.ticketOf(agent)
    if (!master && !ticket) { this.limitSubagent(agent); return }
    const binding: SessionBinding = { disposers: [] }
    this.bindings.set(agent, binding)
    this.retryHealth.restore(agent.id, agent.session.snapshotEvents())
    if (agent.status === 'idle') this.retryHealth.clear(agent.id)
    this.updateModelHealth()
    // Disable variable interpolation so literal ${{ ... }} expressions in team prompts are preserved.
    binding.disposers.push(agent.ctx.systemPrompt.section({ name: 'dsh-superagent-policy', order: 9999, interpolate: false, text: context => {
      const version = this.promptFor(agent, context.signal !== undefined)
      const current = ticket && host.store.tickets.get(ticket.id)
      const composed = host.prompts.compose(version.config, master ? 'orchestrator' : 'worker', current ? host.environment(current) : undefined)
      return `[dsh-superagent prompt revision ${version.revision}]\n${composed}\n${current ? mandateInstructions(current.mandate) : ''}`
    }, ...(master ? { complete: true } : {}) }))
    // A recreated skill scope (e.g. after the skills service restarts) starts empty, so reset `binding.skills` before rebinding.
    const skillScope = agent.ctx.inject(['skills'], scope => {
      binding.scope = scope
      binding.skills = undefined
      this.bindSkills(binding, host.prompts.current())
    })
    binding.disposers.push(() => { skillScope.dispose().catch((error: unknown) => { report(this.ctx, 'warn', 'dsh-superagent could not release a skill scope: %s', String(error)) }) })
    await skillScope
    // Bail out if the agent was disposed while awaiting the skill scope.
    if (this.bindings.get(agent) !== binding) return
    const register = this.registerTool(agent, binding)
    const own = host.tools(agent, ticket).filter(tool => !(master && host.remoteWorkers && PANEL_ONLY_TOOLS.includes(tool.name)))
    for (const tool of own) register(tool.name, tool.description, tool.schema, tool.execute)
    if (master) {
      binding.disposers.push(agent.ctx.tools.restrict({ allow: MASTER_TOOLS }),
        agent.ctx.tools.guard(execution => noWait(execution, () => this.routed(agent))))
      if (host.remoteWorkers) binding.disposers.push(agent.ctx.tools.guard(onlyTools(new Set([...MASTER_TOOLS, ...own.map(tool => tool.name)]))))
    } else {
      // An Executor Session keeps the profile's work tools it has, which DSH requires to be known; its own tools are not masked.
      binding.disposers.push(...this.workOnly(agent, ticket!.id, own.map(tool => tool.name), true))
    }
  }
  /**
   * Whether a Session runs the router preset: as DSH's preset registry last selected it, read through the session projection
   * on a DSH whose registry has no `presetForSession`, else as it was created; `standard`, the safer caps, when unreadable.
   */
  private routed(agent: Agent): boolean {
    try {
      const presets = this.ctx.get('agentPresets') as { presetForSession?: (session: Agent['session']) => string | null } | undefined
      const projections = this.ctx.get('sessionProjections') as { stateOf?: (session: Agent['session'], key: string) => unknown } | undefined
      const selected = typeof presets?.presetForSession === 'function' ? presets.presetForSession(agent.session)
        : projections?.stateOf?.(agent.session, 'agentPreset')
      return (selected ?? agent.session.header.agentPreset) === ROUTER_PRESET
    } catch { return false }
  }
  /**
   * An Executor Session's tools: only the profile's work tools, which DSH requires to be known, and none once its ticket
   * ended. A failed or blocked worker keeps its tools, so a person may continue it in its Session; only automated input waits
   * (see the executor). Read inherited tools through the parent scope, which includes the preset's tools. The global view
   * misses preset tools; the agent's own view also includes local tools such as subagent, which restrict refuses to name.
   * With `remoteWorkers`, any other tool is refused too, such as the session tools dsh-yawn registers on each agent; a ticket
   * splitting a Linear epic also gets the split's Linear tools, any other Linear ticket's worker the reads of its own issue, its comments
   * and the documents that issue links, and any Linear ticket's worker gets the upload tool for images.
   */
  private workOnly(agent: Agent, ticketId: string, own: readonly string[] = [], worker = false): (() => void)[] {
    const store = this.host.store
    const tools = agent.ctx.tools
    const parent = scopeParentOf(agent)
    const remote = this.host.remoteWorkers === true
    const ticket = store.tickets.get(ticketId)
    const trigger = remote && ticket ? sourceTrigger(this.host, ticket) : undefined
    const epic = splitEpic(trigger)
    const issue = linearIssue(trigger)
    const documents = linkedDocuments(trigger)
    const admitted = admittedLinearTools(trigger, epic, issue, documents)
    const admittedLinear = (name: string): boolean => admitted.has(linearTool(name) ?? '')
    const mcp = (name: string): boolean => workerMcp(name) || admittedLinear(name)
    /** What the `linear` server serves instead of the expected tools, which tells a renamed or hidden tool from a missing server. */
    const unserved = (): string => {
      const other = tools.getAll(parent).map(tool => tool.name).filter(name => name.startsWith('mcp__linear__'))
      return other.length ? `the linear MCP server serves only tools it may not use: ${other.slice(0, 10).join(', ')}${other.length > 10 ? `, and ${other.length - 10} more` : ''}`
        : 'the linear MCP server serves none'
    }
    let mask: { key: string, linear: string[], dispose: () => void } | undefined, building = false
    // An MCP server may register its tools after this Session started, so the mask follows the registry.
    const restrict = () => {
      const allow = [...WORK_TOOLS.filter(name => tools.get(name, parent)), ...remote ? tools.getAll(parent).map(tool => tool.name).filter(mcp) : []]
      const key = allow.join('\n')
      if (building || mask?.key === key) return
      const previous = mask
      if (!previous && !allow.length && tools.get('run_code', parent)) {
        report(this.ctx, 'warn', 'dsh-superagent gives %s no tools: it runs under a PTC tool registry, which lists only run_code; mount a native one for its preset', agent.id)
      }
      const linear = allow.filter(admittedLinear)
      building = true
      try { mask = { key, linear, dispose: tools.restrict({ allow }) } } finally { building = false }
      previous?.dispose()
      if (previous && previous.linear.join('\n') === linear.join('\n') || !admitted.size) return
      const subject = epic ? `ticket ${ticketId} splitting ${epic[0]}` : `Linear ticket ${ticketId} (${issue?.[0] ?? 'no identifier'})`
      if (linear.length) report(this.ctx, 'info', 'dsh-superagent built the tools of %s for %s; Linear tools: %s', agent.id, subject, linear.join(', '))
      else report(this.ctx, worker ? 'warn' : 'info', 'dsh-superagent built the tools of %s for %s WITHOUT any Linear tool; %s', agent.id, subject, unserved())
    }
    restrict()
    // Runs inside whoever emitted the event, so a failed rebuild keeps the previous mask instead of throwing there.
    const rebuild = () => {
      try { restrict() } catch (error) { report(this.ctx, 'warn', 'dsh-superagent could not update the tools of %s: %s', agent.id, String(error)) }
    }
    const missing = worker && admitted.size ? setTimeout(() => {
      const current = store.tickets.get(ticketId)
      if (!current || !liveTicket(current)) return
      if (mask?.linear.length) {
        const served = mask.linear.map(linearTool)
        const lacking = [...epic ? [['save_issue', CREATE_TOOL]] : [], UPLOAD_LINEAR_TOOLS].filter(tool => !tool.some(name => served.includes(name))).map(tool => tool.at(-1))
        if (lacking.length) report(this.ctx, 'warn', 'dsh-superagent worker %s for ticket %s still lacks the Linear tools %s 60 s after it started; it has only %s',
          agent.id, ticketId, lacking.join(', '), mask.linear.join(', '))
        return
      }
      report(this.ctx, 'warn', 'dsh-superagent worker %s for ticket %s still has no Linear tools 60 s after it started, so it cannot read its issue or upload screenshots; %s',
        agent.id, ticketId, unserved())
    }, 60_000) : undefined
    missing?.unref?.()
    return [() => { clearTimeout(missing) }, () => mask?.dispose(), agent.ctx.on('tools/change', rebuild), tools.guard(() => {
      const current = store.tickets.get(ticketId)
      return !current || !liveTicket(current) ? 'Ticket ended; new work needs a new authorized ticket' : undefined
    }), ...remote ? [tools.guard(onlyTools(new Set([...WORK_TOOLS, ...own]), mcp))] : [],
    ...epic ? [tools.guard(createUnder(epic)), tools.guard(retrieveForSplit)] : [], ...!epic && issue?.length ? [tools.guard(ownIssueOnly(issue)), tools.guard(retrieveOwn(issue, documents))] : [],
    ...issue && documents.length ? [tools.guard(linkedDocumentsOnly(issue, documents))] : [],
    ...admitted.size ? [tools.guard(imageUploadOnly(issue ?? []))] : []]
  }
  /**
   * A subagent of an Executor Session, or of one of its subagents, which runs under DSH's `standard` preset with the worker's
   * permissions, gets the same work tools as the worker, and none once the worker's ticket ended. With `remoteWorkers`, a
   * subagent whose parents cannot be followed, or whose worker's ticket is gone, gets no tools. Any other agent is left as it is.
   */
  private limitSubagent(agent: Agent): void {
    let parent = agent.session.header.parentSession
    let unplaced = false
    // Up the subagents' parents to the worker, which are loaded while their subagents run.
    for (let depth = 0; parent !== undefined && ticketOfSession(parent) === undefined; depth++) {
      const next = depth < 8 ? this.ctx.agents.get(parent) : undefined
      if (!next) { unplaced = true; break }
      parent = next.session.header.parentSession
    }
    const ticketId = parent === undefined ? undefined : ticketOfSession(parent)
    if (ticketId !== undefined && this.host.store.tickets.get(ticketId)) {
      this.bindings.set(agent, { disposers: this.workOnly(agent, ticketId), subagent: true })
    } else if (this.host.remoteWorkers && (unplaced || ticketId !== undefined)) {
      this.bindings.set(agent, { disposers: [agent.ctx.tools.guard(() => 'dsh-superagent cannot tell whose subagent this is; its tools are refused')], subagent: true })
    }
  }
  /** Register the skills of a prompt version in the agent's skill scope, in place of an earlier version's. */
  private bindSkills(binding: SessionBinding, version: PromptVersion): void {
    const { scope, skills: previous } = binding
    if (!scope || previous?.revision === version.revision) return
    previous?.dispose()
    const disposers: (() => void)[] = []
    for (const [name, content] of this.host.prompts.skills(version.config)) {
      const bundled = name === 'feishu' || name === 'github' ? bundledSkills[name] : undefined
      const team = teamSkill(version.config.skills[name] ?? '')
      const description = bundled?.description ?? team.description ?? (team.content.replace(/\s+/g, ' ').slice(0, 120) || 'Custom dsh-superagent operational skill.')
      disposers.push(scope.skills.register({ name: `${SKILL_PREFIX}${name}`, description, content, source: 'runtime',
        ...(bundled ? { resourceBase: { kind: 'directory' as const, path: dirname(bundled.path) } } : {}) }))
    }
    binding.skills = { revision: version.revision, dispose: () => { disposers.forEach(dispose => dispose()) } }
  }
  /** Return the current prompt version, updating the agent's skills and recording the revision in Store when bound to a model request. */
  private promptFor(agent: Agent, bind: boolean): PromptVersion {
    const version = this.host.prompts.current()
    if (!bind) return version
    const binding = this.bindings.get(agent)
    if (binding) this.bindSkills(binding, version)
    const { store } = this.host
    const revisions = store.get(KV.sessions.prompts(agent.id)) ?? []
    const bound = [...revisions.filter(revision => revision !== version.revision), version.revision]
    if (revisions.at(-1) !== version.revision) store.set(KV.sessions.prompts(agent.id), bound)
    return version
  }
  /** Releases registrations for `agent` in reverse order (LIFO); disposing its skill scope releases its skills as well. */
  private release(agent: Agent): void {
    const binding = this.bindings.get(agent)
    if (!binding) return
    this.bindings.delete(agent)
    binding.skills?.dispose()
    for (const dispose of binding.disposers.splice(0).reverse()) {
      try { dispose() } catch (error) { report(this.ctx, 'warn', 'dsh-superagent could not release what it registered for a Session: %s', String(error)) }
    }
  }
  /** Releases prompt sections, skills, and tools registered by `Sessions` across all decorated agents. */
  dispose(): void { for (const agent of [...this.bindings.keys()]) this.release(agent) }
}
