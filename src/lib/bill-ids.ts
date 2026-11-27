/**
 * Bill ids are lowercase RFC 4122 v4 UUIDs minted by the SERVER with
 * crypto.randomUUID() (createBill). The browser never invents one.
 * Shared by the worker (room-tools.ts) and pages, so both check the same way.
 */
export const BILL_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
export const BILL_ROOM_RE = /^bill:[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/

export const isBillId = (v: unknown): v is string => typeof v === 'string' && BILL_ID_RE.test(v)
export const billScopeId = (billId: string) => `bill:${billId}`
