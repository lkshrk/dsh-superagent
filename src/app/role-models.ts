/** Resolves and seeds per-role default models on newly created sessions without mutating the global DSH default. */
import type { Context } from '@deepseek-ai/cordis'
import type { Agent, ModelSelection } from '@deepseek-ai/dsh-agent'
import { ReasoningEffortId } from '@deepseek-ai/dsh-llm'
import type { RoleModel, Settings } from '../policy.ts'

/** Resolve a configured route through the live provider; catalog membership is not a restriction. */
export async function resolveRoleModel(ctx: Context, model: RoleModel): Promise<ModelSelection> {
  const value = await ctx.llm.resolveCallConfig({ provider: model.provider, model: model.model,
    ...(model.reasoningEffort ? { reasoningEffort: ReasoningEffortId(model.reasoningEffort) } : {}) })
  return { provider: value.provider, model: value.model, ...(value.reasoningEffort ? { reasoningEffort: value.reasoningEffort } : {}) }
}

/** The worker model for a ticket: the first rule naming one of `labels` (case-insensitive), else `executor.model`. */
export function workerModel(executor: Pick<Settings['executor'], 'model' | 'modelRules'>, labels: unknown): RoleModel | null {
  const names = new Set((Array.isArray(labels) ? labels : []).filter(label => typeof label === 'string').map(label => label.trim().toLowerCase()))
  return executor.modelRules.find(rule => names.has(rule.label.toLowerCase()))?.model ?? executor.model
}

/** Seed a role's model onto a session before its first request; a `model` getter runs only when the seed still applies. */
export async function initializeRoleModel(ctx: Context, agent: Agent, model: RoleModel | null | (() => Promise<RoleModel | null>)): Promise<void> {
  const seeded = () => !!agent.session.requestHeader() || agent.session.snapshotEvents().some(event => event.type === 'model/selection')
  if (!model || seeded()) return
  const chosen = typeof model === 'function' ? await model() : model
  if (!chosen || seeded()) return
  const selected = await resolveRoleModel(ctx, chosen)
  if (seeded()) return
  // Not sessionController.selectModel, which also changes the global DSH default.
  agent.session.append('model/selection', selected)
  await ctx.sessionPersistence.flush()
}
