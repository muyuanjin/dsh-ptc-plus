import { Context } from '@deepseek-ai/cordis'
import { buildSessionHeader, checkSessionLog } from '@deepseek-ai/dsh-session'
import { ArraySessionData } from '@deepseek-ai/dsh-session-data'
import { PersistedSessionDataService } from '@deepseek-ai/dsh-session-data-persisted'
import { Session as HostSession } from '@deepseek-ai/dsh-session-store'

export { SESSION_FORMAT_VERSION } from '@deepseek-ai/dsh-session'
export { PersistedSessionDataService }
export { SessionStore, appendPluginRecord, foldSurface } from '@deepseek-ai/dsh-session-store'

export const detachedSessionContext = new Context()
const service = new PersistedSessionDataService(detachedSessionContext)

export function enterSession(ctx, id, data) {
  if (!ctx.get('sessionData')) new PersistedSessionDataService(ctx)
  const session = ctx.sessions.prepare(data ?? new ArraySessionData(
    checkSessionLog(id, buildSessionHeader(id), [], 0, 'snapshot'), ctx.sessionData,
  ), { mode: 'create' })
  ctx.effect(() => ctx.sessions.enter(session))
  ctx.sessions.announce(session)
  return session
}

function detached(mode, id, seed, header, inheritedEventCount) {
  const log = checkSessionLog(id, header, seed, inheritedEventCount, 'snapshot')
  return HostSession.fromData(new ArraySessionData(log, service), { mode })
}

export const Session = {
  create: detached.bind(null, 'create'),
  fromRestore: detached.bind(null, 'restore'),
}
