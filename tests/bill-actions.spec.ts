import { test, expect } from 'deepspace/testing'
import { act, tokenFor } from './helpers/settle'

/**
 * Server-side permission, state and concurrency rules for Settle's actions.
 * Three real signed-in users: a host and two guests.
 */

async function setupOpenBill(host: Parameters<typeof act>[0]) {
  await host.goto('/home') // main-room connection → users row
  const c = await act(host, 'createBill')
  expect(c.success, c.error).toBe(true)
  const billId = c.data.billId as string
  const items: Record<string, string> = {}
  for (const [name, cents] of [
    ['Burger', 1250],
    ['Salad', 899],
    ['Nachos', 1001],
  ] as const) {
    const r = await act(host, 'upsertItem', { billId, name: `__test__ ${name}`, lineTotalCents: cents })
    expect(r.success, r.error).toBe(true)
    items[name] = r.data.itemId
  }
  const s = await act(host, 'setCharges', { billId, taxCents: 287, printedTotalCents: 3150 + 287 })
  expect(s.success, s.error).toBe(true)
  return { billId, items }
}

test.describe('Settle actions', () => {
  test('signed-out callers are refused; the browser cannot spend owner credits', async ({ users, request }) => {
    const unauth = await request.post('/api/actions/createBill', { data: {} })
    expect(unauth.status()).toBe(401)

    const [host] = await users(['Settle Host'])
    await host.page.goto('/home')
    const res = await host.page.request.post('/api/integrations/anthropic/chat-completion', {
      headers: { Authorization: `Bearer ${await tokenFor(host.page)}` },
      data: { messages: [{ role: 'user', content: 'hi' }] },
    })
    expect(res.status()).toBe(403)
  })

  test('host-only actions refuse guests; unknown bills are not found', async ({ users }) => {
    const [host, guest] = await users(['Settle Host', 'Settle Guest A'])
    const { billId, items } = await setupOpenBill(host.page)
    await guest.page.goto('/home')

    for (const [name, params] of [
      ['upsertItem', { billId, name: 'hack', lineTotalCents: 1 }],
      ['upsertItem', { billId, itemId: items.Burger, name: 'hack', lineTotalCents: 1 }],
      ['deleteItem', { billId, itemId: items.Burger }],
      ['setCharges', { billId, taxCents: 0 }],
      ['openBill', { billId }],
      ['finalizeBill', { billId }],
      ['extractReceipt', { billId, mediaType: 'image/jpeg', imageBase64: 'AAAA' }],
    ] as const) {
      const r = await act(guest.page, name, params)
      expect(r, name).toMatchObject({ success: false, code: 'forbidden' })
    }

    for (const bad of ['not-a-uuid', '../app', 'bill:x', '00000000-0000-4000-8000-000000000000']) {
      const r = await act(guest.page, 'joinBill', { billId: bad })
      expect(r, bad).toMatchObject({ success: false, code: 'not_found' })
    }
  })

  test('sharing is blocked until the receipt adds up to the cent', async ({ users }) => {
    const [host] = await users(['Settle Host'])
    const { billId } = await setupOpenBill(host.page)
    const off = await act(host.page, 'setCharges', { billId, printedTotalCents: 3150 + 287 + 1 })
    expect(off.success).toBe(true)
    const blocked = await act(host.page, 'openBill', { billId })
    expect(blocked).toMatchObject({ success: false, code: 'invalid_bill' })
    expect(blocked.error).toMatch(/34\.37.*34\.38/)
    await act(host.page, 'setCharges', { billId, printedTotalCents: 3150 + 287 })
    expect((await act(host.page, 'openBill', { billId })).success).toBe(true)
  })

  test('claims: own-only, concurrent, idempotent; finalize freezes exact totals', async ({ users }) => {
    const [host, ana, ben] = await users(['Settle Host', 'Settle Guest A', 'Settle Guest B'])
    const { billId, items } = await setupOpenBill(host.page)

    // Before opening: nobody can claim.
    expect(await act(host.page, 'setClaim', { billId, itemId: items.Burger, claimed: true })).toMatchObject({
      code: 'wrong_state',
    })
    expect((await act(host.page, 'openBill', { billId })).success).toBe(true)

    // Must join first.
    await ana.page.goto('/home')
    await ben.page.goto('/home')
    expect(await act(ana.page, 'setClaim', { billId, itemId: items.Burger, claimed: true })).toMatchObject({
      code: 'not_joined',
    })
    expect((await act(ana.page, 'joinBill', { billId })).success).toBe(true)
    expect((await act(ben.page, 'joinBill', { billId })).success).toBe(true)

    // A forged userId is ignored: the claim is ALWAYS the caller's own.
    const benId = (await act(ben.page, 'joinBill', { billId })).success && ben.userId
    const forged = await act(ana.page, 'setClaim', { billId, itemId: items.Burger, claimed: true, userId: benId })
    expect(forged.success, forged.error).toBe(true)

    // Three people tap Nachos at the same instant, and Ana double-taps it.
    const burst = await Promise.all([
      act(host.page, 'setClaim', { billId, itemId: items.Nachos, claimed: true }),
      act(ana.page, 'setClaim', { billId, itemId: items.Nachos, claimed: true }),
      act(ana.page, 'setClaim', { billId, itemId: items.Nachos, claimed: true }),
      act(ben.page, 'setClaim', { billId, itemId: items.Nachos, claimed: true }),
    ])
    for (const r of burst) expect(r.success, r.error).toBe(true)

    // Finalize refuses while Salad is unclaimed.
    expect(await act(host.page, 'finalizeBill', { billId })).toMatchObject({ code: 'unclaimed' })
    expect((await act(ben.page, 'setClaim', { billId, itemId: items.Salad, claimed: true })).success).toBe(true)

    // A host edit that breaks the total pauses claiming (needs_fix), then resumes.
    await act(host.page, 'setCharges', { billId, taxCents: 288 })
    expect(await act(ana.page, 'setClaim', { billId, itemId: items.Salad, claimed: true })).toMatchObject({
      code: 'wrong_state',
    })
    await act(host.page, 'setCharges', { billId, taxCents: 287, extraTipMode: 'percent', extraTipValue: 1800 })

    const fin = await act(host.page, 'finalizeBill', { billId })
    expect(fin.success, fin.error).toBe(true)
    const result = fin.data.result
    const byItem = Object.fromEntries(result.items.map((i: any) => [i.itemId, i.claimers]))
    expect(byItem[items.Burger]).toEqual([ana.userId]) // the forged claim landed on Ana, not Ben
    expect(new Set(byItem[items.Nachos])).toEqual(new Set([host.userId, ana.userId, ben.userId]))
    expect(byItem[items.Nachos]).toHaveLength(3) // Ana's double tap = one claim
    expect(result.extraTipCents).toBe(567) // 18% of 31.50
    expect(result.grandTotalCents).toBe(3150 + 287 + 567)
    const sum = result.people.reduce((a: number, p: any) => a + p.totalCents, 0)
    expect(sum).toBe(result.grandTotalCents)

    // Locked.
    expect(await act(ana.page, 'setClaim', { billId, itemId: items.Salad, claimed: true })).toMatchObject({
      code: 'wrong_state',
    })
    expect(await act(host.page, 'upsertItem', { billId, name: 'late', lineTotalCents: 1 })).toMatchObject({
      code: 'wrong_state',
    })
  })

  test('emailMyShare (real worker): refused before finalize and for non-participants; sends nothing', async ({ users }) => {
    const [host, outsider] = await users(['Settle Host', 'Settle Guest B'])
    const { billId, items } = await setupOpenBill(host.page)
    expect(await act(host.page, 'emailMyShare', { billId })).toMatchObject({ success: false, code: 'wrong_state' })
    await act(host.page, 'openBill', { billId })
    for (const id of Object.values(items)) await act(host.page, 'setClaim', { billId, itemId: id, claimed: true })
    expect(await act(host.page, 'emailMyShare', { billId })).toMatchObject({ success: false, code: 'wrong_state' })
    expect((await act(host.page, 'finalizeBill', { billId })).success).toBe(true)
    await outsider.page.goto('/home')
    expect(await act(outsider.page, 'emailMyShare', { billId })).toMatchObject({ success: false, code: 'forbidden' })
    expect(await act(outsider.page, 'emailMyShare', { billId: 'not-a-uuid' })).toMatchObject({ code: 'not_found' })
  })

  test('race: every claim that reported success is in the frozen result', async ({ users }) => {
    test.setTimeout(120_000)
    const [host, ana, ben] = await users(['Settle Host', 'Settle Guest A', 'Settle Guest B'])
    await ana.page.goto('/home')
    await ben.page.goto('/home')
    let landed = 0
    let refused = 0
    for (let round = 0; round < 3; round++) {
      const { billId, items } = await setupOpenBill(host.page)
      // More items so the claim stream lasts long enough to straddle finalize.
      const extra: string[] = []
      for (let i = 0; i < 8; i++) {
        const r = await act(host.page, 'upsertItem', { billId, name: `__test__ x${i}`, lineTotalCents: 0 })
        extra.push(r.data.itemId)
      }
      await act(host.page, 'openBill', { billId })
      await act(ana.page, 'joinBill', { billId })
      await act(ben.page, 'joinBill', { billId })
      // Host claims everything so finalize is allowed whatever the race does.
      const ids = [...Object.values(items), ...extra]
      for (const id of ids) await act(host.page, 'setClaim', { billId, itemId: id, claimed: true })

      // Two guests claim item after item, in sequence; finalize fires mid-stream.
      const stream = (page: typeof ana.page, user: string) =>
        (async () => {
          const out: { r: Awaited<ReturnType<typeof act>>; user: string; itemId: string }[] = []
          for (const itemId of ids) out.push({ r: await act(page, 'setClaim', { billId, itemId, claimed: true }), user, itemId })
          return out
        })()
      const sa = stream(ana.page, ana.userId!)
      const sb = stream(ben.page, ben.userId!)
      await new Promise((res) => setTimeout(res, 250 + round * 250))
      const fin = await act(host.page, 'finalizeBill', { billId })
      const outcomes = [...(await sa), ...(await sb)]
      expect(fin.success, fin.error).toBe(true)
      const result = fin.data.result
      const byItem = Object.fromEntries(result.items.map((i: any) => [i.itemId, i.claimers as string[]]))
      for (const { r, user, itemId } of outcomes) {
        if (r.success) {
          landed++
          expect(byItem[itemId], `round ${round}: ${user} on ${itemId}`).toContain(user)
        } else {
          refused++
          expect(['wrong_state', 'locked']).toContain(r.code)
        }
      }
      expect(result.people.reduce((a: number, p: any) => a + p.totalCents, 0)).toBe(result.grandTotalCents)
    }
    console.log(`[race] ${landed} claims landed before the lock, ${refused} were refused after it`)
    // The test is only meaningful if BOTH sides of the lock were exercised.
    expect(landed).toBeGreaterThan(0)
    expect(refused).toBeGreaterThan(0)
  })
})
