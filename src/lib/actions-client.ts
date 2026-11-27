/**
 * Browser → server action calls. The browser never writes bill data itself;
 * it asks an action, and the action decides (see src/actions/bill-actions.ts).
 */

import { getAuthToken } from 'deepspace'

export type ActionOutcome<T> = { ok: true; data: T } | { ok: false; error: string; code?: string }

export async function callAction<T = unknown>(
  name: string,
  params: Record<string, unknown> = {},
): Promise<ActionOutcome<T>> {
  const token = await getAuthToken()
  if (!token) return { ok: false, error: 'Please sign in first.', code: 'unauthenticated' }
  try {
    const res = await fetch(`/api/actions/${encodeURIComponent(name)}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify(params),
    })
    const body = (await res.json().catch(() => null)) as
      | { success?: boolean; data?: T; error?: string; code?: string }
      | null
    if (res.ok && body?.success) return { ok: true, data: body.data as T }
    return {
      ok: false,
      error: body?.error ?? (res.status === 401 ? 'Please sign in again.' : `Something went wrong (${res.status}).`),
      code: body?.code,
    }
  } catch {
    return { ok: false, error: 'Network problem. Check your connection and try again.', code: 'network' }
  }
}
