/**
 * Everything a bill page needs, live. Must be used inside the bill's
 * `bill:<id>` RecordScope.
 *
 * The browser only READS here. Numbers shown before finalize (validation
 * banner, "your total so far") are computed with the SAME money.ts the server
 * uses, but they're previews: the server recomputes at openBill / finalizeBill
 * and its answer is the one that counts.
 */

import { useEffect, useMemo, useRef, useState } from 'react'
import { useAuth, useQuery } from 'deepspace'
import { allocate, tipFromPercent, validateBill } from '../../lib/money'
import type { BillMeta, Claim, Item, Person } from '../../lib/bill-types'
import { callAction } from '../../lib/actions-client'

const ALL = { limit: 1000 }

export function useBill(billId: string) {
  const { userId } = useAuth()
  const metaQ = useQuery<BillMeta>('bill-meta', ALL)
  const itemsQ = useQuery<Item>('bill-items', { ...ALL, orderBy: 'position', orderDir: 'asc' })
  const claimsQ = useQuery<Claim>('bill-claims', ALL)
  const peopleQ = useQuery<Person>('bill-people', ALL)

  const ready = [metaQ, itemsQ, claimsQ, peopleQ].every((q) => q.status === 'ready')
  const meta = metaQ.records.find((r) => r.recordId === billId)?.data ?? null
  const items = itemsQ.records
  const claims = claimsQ.records.map((r) => r.data)
  const people = peopleQ.records.map((r) => r.data)

  const isHost = !!meta && meta.hostId === userId
  const joined = !!userId && people.some((p) => p.userId === userId)

  // Join automatically the first time a signed-in user opens the link.
  const [joinError, setJoinError] = useState<string | null>(null)
  const joining = useRef(false)
  useEffect(() => {
    if (!ready || !meta || joined || joining.current || !userId) return
    if (meta.status === 'finalized' || meta.status === 'finalizing') return
    joining.current = true
    void callAction('joinBill', { billId }).then((r) => {
      joining.current = false
      if (!r.ok) setJoinError(r.error)
    })
  }, [ready, meta, joined, userId, billId])

  const derived = useMemo(() => {
    if (!meta) return null
    const lineItems = items.map((i) => ({ id: i.recordId, lineTotalCents: i.data.lineTotalCents }))
    const subtotal = lineItems.reduce((a, i) => a + i.lineTotalCents, 0)
    const validation =
      meta.printedTotalCents === null || meta.printedTotalCents === undefined
        ? { ok: false, computedTotalCents: NaN, diffCents: NaN, problems: ['enter the receipt total'] }
        : validateBill({
            items: lineItems,
            taxCents: meta.taxCents ?? 0,
            feesCents: meta.feesCents ?? 0,
            discountCents: meta.discountCents ?? 0,
            printedTipCents: meta.printedTipCents ?? 0,
            printedTotalCents: meta.printedTotalCents,
          })
    const extraTip =
      meta.extraTipMode === 'percent'
        ? safeTip(subtotal, meta.extraTipValue)
        : meta.extraTipMode === 'amount'
          ? meta.extraTipValue ?? 0
          : 0
    let preview: ReturnType<typeof allocate> | null = null
    try {
      preview = allocate({
        items: lineItems,
        claims,
        participants: people.map((p) => ({ userId: p.userId, joinedAt: p.joinedAt ?? 0 })),
        taxCents: meta.taxCents ?? 0,
        feesCents: meta.feesCents ?? 0,
        discountCents: meta.discountCents ?? 0,
        tipCents: (meta.printedTipCents ?? 0) + extraTip,
      })
    } catch {
      preview = null // e.g. a half-edited bill with invalid numbers
    }
    const claimersOf = new Map<string, string[]>()
    for (const c of claims) {
      if (!claimersOf.has(c.itemId)) claimersOf.set(c.itemId, [])
      const l = claimersOf.get(c.itemId)!
      if (!l.includes(c.userId)) l.push(c.userId)
    }
    return { subtotal, validation, extraTip, preview, claimersOf }
  }, [meta, items, claims, people])

  const nameOf = (uid: string) => people.find((p) => p.userId === uid)?.displayName || 'Guest'

  return { ready, meta, items, claims, people, userId, isHost, joined, joinError, derived, nameOf }
}

function safeTip(base: number, bp: number | undefined) {
  try {
    return tipFromPercent(base, bp ?? 0)
  } catch {
    return 0
  }
}

export type BillState = ReturnType<typeof useBill>
