/** Checks the CI of the pull requests a worker hands back as ready. */
import type { Ticket } from '../core/index.ts'
import type { SourceContext } from './host.ts'
import { pullsOf, readPull, type Pull } from './github-pull.ts'
import { ciCounts, pullChecks } from './github-read.ts'
import { pause } from './poll.ts'

/** GitHub creates the checks of a pushed commit some seconds late, so a head commit without any is read again for this long. */
const CHECKS_APPEAR_MS = 15_000, CHECKS_READ_MS = 3000

/** Why `pulls`, or else the ticket's own open ones, are not ready by CI: a check of a head commit failed or still runs. A pull request that stays without checks is no reason. */
export async function notReady(ctx: SourceContext, ticket: Pick<Ticket, 'follows'>, pulls: Pull[], signal?: AbortSignal): Promise<string | undefined> {
  const named = pulls.length ? pulls : await Promise.all(
    pullsOf({ follows: ticket.follows?.filter(follow => follow.own) }, true).map(({ number, repository }) => readPull(ctx, number, signal, repository)))
  const reasons = await Promise.all(named.filter(pull => pull.state === 'open' && !pull.merged).map(async pull => {
    const read = async () => ciCounts(await pullChecks(ctx.commands.repo(pull.repository).withSignal(signal), pull.head.sha))
    let counts = await read()
    for (let waited = 0; !counts.total && waited < CHECKS_APPEAR_MS; waited += CHECKS_READ_MS) {
      await pause(CHECKS_READ_MS, signal ?? new AbortController().signal)
      signal?.throwIfAborted()
      counts = await read()
    }
    const said = [counts.failed ? `${counts.failed} failed` : '', counts.running ? `${counts.running} still running` : ''].filter(Boolean).join(', ')
    return said ? [`PR #${pull.number} at ${pull.head.sha.slice(0, 7)}: ${said}`] : []
  }))
  return reasons.flat().join('; ') || undefined
}
