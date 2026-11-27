import type { Page } from '@playwright/test'

/** The signed-in user's JWT, fetched the same way the SDK's getAuthToken() does. */
export async function tokenFor(page: Page): Promise<string> {
  const res = await page.request.post('/api/auth/token', { headers: { 'Content-Type': 'application/json' } })
  const body = (await res.json()) as { token?: string }
  if (!body.token) throw new Error(`no token (status ${res.status()})`)
  return body.token
}

export type ActionBody = { success: boolean; data?: any; error?: string; code?: string }

/** POST /api/actions/<name> as the page's signed-in user. */
export async function act(page: Page, name: string, params: Record<string, unknown> = {}): Promise<ActionBody> {
  const res = await page.request.post(`/api/actions/${name}`, {
    headers: { Authorization: `Bearer ${await tokenFor(page)}`, 'Content-Type': 'application/json' },
    data: params,
  })
  return (await res.json()) as ActionBody
}
