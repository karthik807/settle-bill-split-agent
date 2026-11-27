/**
 * Server-side tools that read and write ONE RecordRoom with RBAC switched off.
 *
 * Moved out of action-routes.ts (unchanged apart from the room id) so Settle
 * actions can target a per-bill room, `bill:<uuid>`, as well as the app's
 * main room `app:<APP_ID>`.
 *
 * Only two room shapes are ever opened:
 *   - the main room (`mainRoomId(env)`)
 *   - a bill room, whose id MUST match BILL_ROOM_RE: `bill:` + a lowercase
 *     RFC 4122 version-4 UUID, exactly what `crypto.randomUUID()` produces.
 * Anything else throws before a Durable Object is touched.
 */

import {
  apiWorkerFetch,
  lookupOwn,
  normalizeApiError,
  splitIntegrationEndpoint,
} from 'deepspace/worker'
import type { ActionResult, ActionTools } from 'deepspace/worker'
import { integrations } from '../integrations.js'
import type { Env } from '../../worker.js'

/** A bill id: lowercase v4 UUID, as minted by crypto.randomUUID() on the server. */
export const BILL_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
export const BILL_ROOM_RE = /^bill:[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/

export function mainRoomId(env: Env): string {
  return `app:${env.DEEPSPACE_APP_ID}`
}

/** Validate a bill id from request input and return its room id, or null. */
export function billRoomId(billId: unknown): string | null {
  return typeof billId === 'string' && BILL_ID_RE.test(billId) ? `bill:${billId}` : null
}

export function createRoomTools(
  env: Env,
  userId: string,
  callerJwt: string,
  roomId: string = mainRoomId(env),
): ActionTools {
  if (roomId !== mainRoomId(env) && !BILL_ROOM_RE.test(roomId)) {
    // Defence in depth: callers should go through billRoomId(), but a bad id
    // must never reach idFromName (that would CREATE an arbitrary room).
    throw new Error(`Refusing to open room ${JSON.stringify(roomId)}`)
  }
  const stub = env.RECORD_ROOMS.get(env.RECORD_ROOMS.idFromName(roomId))

  // The DO returns ActionResult<unknown>; callers below supply the precise
  // operation result type fixed by the SDK tools-api wire contract.
  async function execTool<TData>(
    tool: string,
    params: Record<string, unknown>,
  ): Promise<ActionResult<TData>> {
    const res = await stub.fetch(
      new Request('https://internal/api/tools/execute', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-User-Id': userId,
          'X-App-Action': 'true',
        },
        body: JSON.stringify({ tool, params }),
      }),
    )
    return res.json() as Promise<ActionResult<TData>>
  }

  async function callIntegration<T>(endpoint: string, data?: unknown): Promise<ActionResult<T>> {
    // "name/endpoint", both plain identifiers: anything else could reach
    // another api-worker route carrying the owner's token.
    const target = splitIntegrationEndpoint(endpoint)
    if (!target) {
      return {
        success: false,
        code: 'invalid_integration_endpoint',
        error: `Integration endpoint ${JSON.stringify(endpoint)} must be "<integration>/<endpoint>"`,
      }
    }
    const integrationName = target.name
    const billingMode = lookupOwn(integrations, integrationName)?.billing ?? 'developer'

    // The api-worker bills the JWT subject: owner for developer mode, caller
    // for user mode. It does not accept a client-supplied billing override.
    const jwt = billingMode === 'developer' ? env.APP_OWNER_JWT : callerJwt
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${jwt}`,
    }

    // Composio files connections per app, so identify this app as the
    // /api/integrations proxy does; otherwise an action looks for the user's
    // connection in a different namespace. Pre-first-deploy there is no token:
    // omit both and let the api-worker fail closed.
    if (integrationName === 'composio' && env.APP_IDENTITY_TOKEN) {
      headers['x-app-identity-token'] = env.APP_IDENTITY_TOKEN
      headers['x-app-id'] = env.DEEPSPACE_APP_ID
    }

    const res = await apiWorkerFetch(env, target.path, {
      method: 'POST',
      headers,
      body: JSON.stringify(data ?? {}),
    })
    const payload = (await res.json()) as Record<string, unknown>
    if (!res.ok || payload.success === false) {
      return { success: false, ...normalizeApiError(res.status, payload) }
    }
    return payload as ActionResult<T>
  }

  return {
    create: (collection, data, recordId) =>
      execTool('records.create', { collection, data, recordId }),
    update: (collection, recordId, data) =>
      execTool('records.update', { collection, recordId, data }),
    remove: (collection, recordId) => execTool('records.delete', { collection, recordId }),
    deleteWhere: (collection, where, limit) =>
      execTool('records.deleteWhere', { collection, where, limit }),
    get: (collection, recordId) => execTool('records.get', { collection, recordId }),
    query: (collection, options) => execTool('records.query', { collection, ...options }),
    integration: callIntegration,
    registerUser: (options) => execTool('users.register', { ...options }),
  }
}
