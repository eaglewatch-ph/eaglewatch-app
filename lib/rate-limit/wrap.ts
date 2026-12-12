import 'server-only'
import { checkRateLimit, type RateLimitResult } from './check'
import { RATE_LIMITS, USER_MESSAGES, type RateLimitName } from './limits'
import { logAuditEvent } from '@/lib/audit-log'
import { requireUser } from '@/lib/auth'

export class RateLimitError extends Error {
  constructor(
    public readonly limit: number,
    public readonly retryAfter: number,
    public readonly limitName: RateLimitName,
  ) {
    super('rate_limit_exceeded')
    this.name = 'RateLimitError'
  }
}

export function rateLimitKey(name: RateLimitName, scopeId: string): string {
  return `${name}:${scopeId}`
}

export function rateLimitError(
  r: Extract<RateLimitResult, { allowed: false }>,
  name: RateLimitName,
) {
  return {
    error: 'rate_limit_exceeded' as const,
    message: USER_MESSAGES[name] ?? formatGenericMessage(r.retryAfter),
    retryAfter: r.retryAfter,
  }
}

function formatGenericMessage(retryAfter: number): string {
  if (retryAfter < 60) {
    return `You're submitting too quickly. Try again in ${retryAfter} seconds.`
  }
  const mins = Math.ceil(retryAfter / 60)
  return mins === 1
    ? "You're submitting too quickly. Try again in about 1 minute."
    : `You're submitting too quickly. Try again in about ${mins} minutes.`
}

/**
 * Direct gate — call from inside any server action when you need control
 * over user resolution or want to call gate() multiple times in one action.
 */
export async function gate(
  name: RateLimitName,
  scopeId: string,
  ctx?: {
    userId?: string
    metadata?: Record<string, unknown>
    resourceType?: string
    resourceId?: string
    /** Refuse when the limiter cannot confirm the reservation (a privileged read); default fails open like every other limit. */
    failClosed?: boolean
  },
): Promise<RateLimitResult> {
  const opts = RATE_LIMITS[name]
  const result = await checkRateLimit({
    key: rateLimitKey(name, scopeId),
    limit: opts.limit,
    windowSeconds: opts.windowSeconds,
    failClosed: ctx?.failClosed,
  })
  if (!result.allowed) {
    void logAuditEvent({
      action: 'rate_limit.exceeded',
      actor: ctx?.userId ? { id: ctx.userId } : undefined,
      resourceType: ctx?.resourceType,
      resourceId: ctx?.resourceId,
      metadata: {
        limit_name: name,
        retry_after: result.retryAfter,
        bucket_scope: scopeId,
        ...ctx?.metadata,
      },
    }).catch(() => {
      /* logAuditEvent never throws by design; this catch is belt-and-suspenders */
    })
  }
  return result
}

/**
 * Higher-order wrapper. Resolves the current user via requireUser, gates
 * against the named limit (or default_server_action if name is null), and
 * invokes the handler only when allowed.
 */
export function withRateLimit<TArgs extends unknown[], TResult>(
  name: RateLimitName | null,
  handler: (user: { id: string }, ...args: TArgs) => Promise<TResult>,
) {
  return async (...args: TArgs) => {
    const user = await requireUser()
    const limitName: RateLimitName = name ?? 'default_server_action'
    const limit = await gate(limitName, `user:${user.id}`, { userId: user.id })
    if (!limit.allowed) return rateLimitError(limit, limitName)
    return handler({ id: user.id }, ...args)
  }
}
