/** Checks the CI of the pull requests a worker hands back as ready. */
import type { Ticket } from '../core/index.ts'
import type { SourceContext } from './host.ts'
import { pullsOf, readPull, type Pull } from './github-pull.ts'
import { ciCounts, pullChecks } from './github-read.ts'

/** Why `pulls`, or else the ticket's own open ones, are not ready by CI: a check of a head commit failed or still runs. A pull request without checks is no reason. */
export async function notReady(ctx: SourceContext, ticket: Pick<Ticket, 'follows'>, pulls: Pull[], signal?: AbortSignal): Promise<string | undefined> {
  const named = pulls.length ? pulls : await Promise.all(
    pullsOf({ follows: ticket.follows?.filter(follow => follow.own) }, true).map(({ number, repository }) => readPull(ctx, number, signal, repository)))
  const reasons = await Promise.all(named.filter(pull => pull.state === 'open' && !pull.merged).map(async pull => {
    const { failed, running } = ciCounts(await pullChecks(ctx.commands.repo(pull.repository).withSignal(signal), pull.head.sha))
    const counts = [failed ? `${failed} failed` : '', running ? `${running} still running` : ''].filter(Boolean).join(', ')
    return counts ? [`PR #${pull.number} at ${pull.head.sha.slice(0, 7)}: ${counts}`] : []
  }))
  return reasons.flat().join('; ') || undefined
}
