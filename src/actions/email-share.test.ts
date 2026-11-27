import { describe, expect, it } from 'vitest'
import type { ActionResult, ActionTools } from 'deepspace/worker'
import { EMAIL_DAILY_CAP, emailMyShareCore } from './email-share'
import { buildShareEmail } from '../lib/share-email'
import type { BillMeta, BillResult } from '../lib/bill-types'

// ---------------------------------------------------------------------------
// In-memory stand-in for ActionTools. `integration` is the EXTERNAL BOUNDARY:
// it records the would-be email instead of sending it.
// ---------------------------------------------------------------------------
class FakeTools {
  store = new Map<string, Map<string, Record<string, unknown>>>()
  sent: { endpoint: string; body: Record<string, unknown> }[] = []
  failSend = false

  private coll(c: string) {
    if (!this.store.has(c)) this.store.set(c, new Map())
    return this.store.get(c)!
  }
  tools(): ActionTools {
    const ok = <T>(data: T) => ({ success: true as const, data })
    const notFound = { success: false as const, error: 'Record not found' }
    return {
      create: async (c: string, data: Record<string, unknown>, id?: string) => {
        const rid = id ?? `r${this.coll(c).size + 1}`
        this.coll(c).set(rid, { ...(this.coll(c).get(rid) ?? {}), ...data })
        return ok({ recordId: rid })
      },
      update: async (c: string, id: string, data: Record<string, unknown>) => {
        const cur = this.coll(c).get(id)
        if (!cur) return notFound
        this.coll(c).set(id, { ...cur, ...data })
        return ok({ recordId: id })
      },
      remove: async (c: string, id: string) => (this.coll(c).delete(id) ? ok({ recordId: id }) : notFound),
      deleteWhere: async () => ok({ deleted: 0 }),
      get: async (c: string, id: string) => {
        const d = this.coll(c).get(id)
        return d ? ok({ record: { recordId: id, data: structuredClone(d) } }) : notFound
      },
      query: async (c: string) =>
        ok({ records: [...this.coll(c)].map(([recordId, data]) => ({ recordId, data })), count: this.coll(c).size }),
      integration: async (endpoint: string, body?: unknown) => {
        this.sent.push({ endpoint, body: body as Record<string, unknown> })
        return (this.failSend ? { success: false, error: 'provider down' } : { success: true, data: { id: 'x' } }) as ActionResult<never>
      },
      registerUser: async () => notFound,
    } as unknown as ActionTools
  }
}

const BILL = '11111111-1111-4111-8111-111111111111'
const ANA = 'user-ana'
const BEN = 'user-ben'
const OUTSIDER = 'user-zed'

const result: BillResult = {
  computedAt: 1,
  grandTotalCents: 2000,
  extraTipCents: 0,
  people: [
    { userId: ANA, displayName: 'Ana Lovelace', itemsCents: 1250, taxCents: 100, feesCents: 0, discountCents: 0, tipCents: 150, totalCents: 1500 },
    { userId: BEN, displayName: 'Ben Secretname', itemsCents: 400, taxCents: 40, feesCents: 0, discountCents: 0, tipCents: 60, totalCents: 500 },
  ],
  items: [
    { itemId: 'i1', name: 'Burger <b>x</b>', lineTotalCents: 1000, claimers: [ANA] },
    { itemId: 'i2', name: 'Nachos', lineTotalCents: 500, claimers: [ANA, BEN] },
    { itemId: 'i3', name: 'Ben-only Oysters', lineTotalCents: 150, claimers: [BEN] },
  ],
}

function setup(status: BillMeta['status'] = 'finalized') {
  const room = new FakeTools()
  const main = new FakeTools()
  room.store.set('bill-meta', new Map([[BILL, { title: 'Dinner', currency: null, status, result: status === 'finalized' ? result : null, emailStatus: null, hostId: BEN }]]))
  room.store.set('bill-people', new Map([[ANA, { userId: ANA }], [BEN, { userId: BEN }]]))
  main.store.set('users', new Map([
    [ANA, { email: 'ana@example.com', name: 'Ana Lovelace' }],
    [BEN, { email: 'ben@example.com', name: 'Ben Secretname' }],
    [OUTSIDER, { email: 'zed@example.com' }],
  ]))
  const run = (userId: string, now?: Date) =>
    emailMyShareCore({ userId, billId: BILL, room: room.tools(), main: main.tools(), origin: 'https://settle.test', now })
  return { room, main, run }
}

describe('emailMyShare', () => {
  it('sends ONE email to the caller’s own address, built from the frozen result', async () => {
    const { main, room, run } = setup()
    const r = await run(ANA)
    expect(r).toEqual({ success: true, data: { status: 'sent' } })
    expect(main.sent).toHaveLength(1)
    const { endpoint, body } = main.sent[0]
    expect(endpoint).toBe('email/send')
    expect(body.to).toBe('ana@example.com')
    expect(Object.keys(body).sort()).toEqual(['html', 'subject', 'text', 'to']) // no from, reply_to, cc, bcc
    expect(room.sent).toHaveLength(0)
  })

  it('contains only the caller’s share: no other names, amounts or addresses', async () => {
    const { main, run } = setup()
    await run(ANA)
    const all = JSON.stringify(main.sent[0].body)
    for (const leak of ['Ben Secretname', 'ben@example.com', 'Ben-only Oysters', '$5.00', 'user-ben']) {
      expect(all).not.toContain(leak)
    }
    expect(all).toContain('$15.00')
    expect(all).toContain('Nachos')
    expect(main.sent[0].body.html).toContain('Burger &lt;b&gt;x&lt;/b&gt;') // escaped
  })

  it('refuses someone who is not on the bill, and sends nothing', async () => {
    const { main, run } = setup()
    expect(await run(OUTSIDER)).toMatchObject({ success: false, code: 'forbidden' })
    expect(main.sent).toHaveLength(0)
  })

  it.each(['draft', 'open', 'needs_fix', 'finalizing'] as const)('refuses a %s bill', async (status) => {
    const { main, run } = setup(status)
    expect(await run(ANA)).toMatchObject({ success: false, code: 'wrong_state' })
    expect(main.sent).toHaveLength(0)
  })

  it(`caps at ${EMAIL_DAILY_CAP} per user per UTC day, and resets the next day`, async () => {
    const { main, run } = setup()
    const day1 = new Date('2026-11-27T23:00:00Z')
    for (let i = 0; i < EMAIL_DAILY_CAP; i++) expect((await run(ANA, day1)).success).toBe(true)
    expect(await run(ANA, day1)).toMatchObject({ success: false, code: 'rate_limited' })
    expect(main.sent).toHaveLength(EMAIL_DAILY_CAP)
    expect((await run(BEN, day1)).success).toBe(true) // per user
    expect((await run(ANA, new Date('2026-11-28T00:30:00Z'))).success).toBe(true) // next UTC day
  })

  it('never writes an address into any bill-room record (sent and failed paths)', async () => {
    const { room, main, run } = setup()
    await run(ANA)
    main.failSend = true
    expect(await run(BEN)).toMatchObject({ success: false, code: 'send_failed' })
    const dump = JSON.stringify([...room.store].map(([c, m]) => [c, [...m]]))
    expect(dump).not.toMatch(/@/)
    expect(room.store.get('bill-meta')!.get(BILL)!.emailStatus).toEqual({ [ANA]: 'sent', [BEN]: 'failed' })
  })

  it('a failed send is reported clearly and recorded as failed only', async () => {
    const { main, room, run } = setup()
    main.failSend = true
    const r = await run(ANA)
    expect(r).toMatchObject({ success: false, code: 'send_failed' })
    expect((r as { error: string }).error).toMatch(/couldn't send/i)
    expect(room.store.get('bill-meta')!.get(BILL)!.emailStatus).toEqual({ [ANA]: 'failed' })
  })

  it('no usable address → refused, nothing sent', async () => {
    const { main, run } = setup()
    main.store.get('users')!.set(ANA, { email: '' })
    expect(await run(ANA)).toMatchObject({ success: false, code: 'no_address' })
    expect(main.sent).toHaveLength(0)
  })

  it('a participant with no items has nothing to send', async () => {
    const { room, main, run } = setup()
    room.store.get('bill-people')!.set('user-cy', { userId: 'user-cy' })
    main.store.get('users')!.set('user-cy', { email: 'cy@example.com' })
    expect(await run('user-cy')).toMatchObject({ success: false, code: 'no_share' })
    expect(main.sent).toHaveLength(0)
  })

  it('two people sending at once both keep their status entry', async () => {
    const { room, run } = setup()
    await Promise.all([run(ANA), run(BEN)])
    expect(room.store.get('bill-meta')!.get(BILL)!.emailStatus).toEqual({ [ANA]: 'sent', [BEN]: 'sent' })
  })
})

describe('buildShareEmail', () => {
  it('returns null for someone not in the result', () => {
    expect(buildShareEmail(result, 'nobody', 'x', null, 'https://x')).toBeNull()
  })
})
