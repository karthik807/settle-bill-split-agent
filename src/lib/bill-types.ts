/**
 * Shapes of Settle records (the `data` part of each record envelope).
 * Shared by the worker (actions) and the browser (pages). All *Cents are
 * integer cents.
 */

import type { PersonShare } from './money'

export type BillStatus = 'draft' | 'open' | 'needs_fix' | 'finalizing' | 'finalized'

export type Extraction = {
  status: 'running' | 'done' | 'failed'
  model?: string
  warnings?: string[]
  error?: string
  at: number
}

export type BillResult = {
  computedAt: number
  grandTotalCents: number
  extraTipCents: number
  people: (PersonShare & { displayName: string })[]
  items: { itemId: string; name: string; lineTotalCents: number; claimers: string[] }[]
}

export type BillMeta = {
  hostId: string
  hostName: string
  title: string
  currency: string | null
  status: BillStatus
  taxCents: number
  feesCents: number
  discountCents: number
  printedTipCents: number
  printedTotalCents: number | null
  extraTipMode: 'none' | 'percent' | 'amount'
  /** basis points (percent) or cents (amount) */
  extraTipValue: number
  receiptKey: string | null
  extraction: Extraction | null
  result: BillResult | null
  finalizedAt: number | null
  emailStatus: Record<string, 'sent' | 'failed' | 'skipped'> | null
}

export type Item = {
  name: string
  quantity: number
  unitPriceCents: number | null
  lineTotalCents: number
  position: number
  source: 'llm' | 'host'
}

export type Claim = {
  itemId: string
  userId: string
}

export type Person = {
  userId: string
  displayName: string
  joinedAt: number
  isHost: boolean
}
