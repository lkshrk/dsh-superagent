import type { Context } from '@deepseek-ai/cordis'
import { checkSessionLog, SessionId, type Session as SessionInterface, type SessionHeader } from '@deepseek-ai/dsh-session'
import { ArraySessionData, SessionDataService, type SessionData, type SessionDataCreateOptions } from '@deepseek-ai/dsh-session-data'
import { SessionStore } from '@deepseek-ai/dsh-session-store'

class MemorySessionData extends SessionDataService {
  protected async createData(header: SessionHeader, options: SessionDataCreateOptions): Promise<SessionData> {
    return new ArraySessionData(checkSessionLog(header.id, header, options.seed, options.inheritedEventCount, 'detached'), this)
  }
  open(): never { throw new Error('MemorySessionData stores nothing to open') }
}

/** Mount dsh's Session store over in-memory Session data, so Sessions read their states as under a real dsh. */
export async function mountSessions(ctx: Context): Promise<void> {
  await ctx.plugin(MemorySessionData)
  await ctx.plugin(SessionStore)
}

/** A new store-owned in-memory Session, as a test's Agent holds it. */
export async function memorySession(ctx: Context, id: string): Promise<SessionInterface> {
  const data = await ctx.sessionData.create(SessionId(id))
  const session = ctx.sessions.prepare(data, { mode: 'create' })
  ctx.sessions.enter(session)
  ctx.sessions.announce(session)
  return session
}
