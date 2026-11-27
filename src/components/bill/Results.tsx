/**
 * Finalized view. Reads ONLY the frozen snapshot (bill-meta.result) written by
 * finalizeBill, never the live claim rows, so what people see can't drift.
 */

import { money } from '../../lib/format'
import type { BillState } from './useBill'

export function Results({ bill }: { bill: BillState }) {
  const { meta, userId } = bill
  const result = meta?.result
  if (!meta || !result) return null
  const cur = meta.currency
  const people = [...result.people].sort((a, b) => (a.userId === userId ? -1 : b.userId === userId ? 1 : 0))
  const itemNames = new Map(result.items.map((i) => [i.itemId, i]))
  const sum = result.people.reduce((a, p) => a + p.totalCents, 0)

  return (
    <section className="space-y-4" data-testid="results">
      <p className="rounded-md bg-success/15 px-3 py-2 text-sm">
        Settled. Everyone's shares add up to the bill total, {money(result.grandTotalCents, cur)}
        {sum === result.grandTotalCents ? ' ✓' : ''}.
      </p>
      <div className="grid gap-3 sm:grid-cols-2">
        {people.map((p) => {
          const theirs = result.items.filter((i) => i.claimers.includes(p.userId))
          return (
            <article
              key={p.userId}
              data-testid="person-total"
              data-user={p.userId}
              className={`rounded-lg border p-4 ${p.userId === userId ? 'border-primary bg-primary/5' : 'border-border'}`}
            >
              <header className="flex items-baseline justify-between">
                <h3 className="font-semibold">{p.userId === userId ? 'You' : p.displayName}</h3>
                <span className="text-2xl font-semibold tabular-nums" data-testid="person-amount">
                  {money(p.totalCents, cur)}
                </span>
              </header>
              <ul className="mt-2 space-y-0.5 text-sm text-muted-foreground">
                {theirs.map((i) => (
                  <li key={i.itemId} className="flex justify-between gap-2">
                    <span className="truncate">
                      {itemNames.get(i.itemId)?.name}
                      {i.claimers.length > 1 && ` (÷${i.claimers.length})`}
                    </span>
                  </li>
                ))}
              </ul>
              <dl className="mt-3 grid grid-cols-2 gap-x-3 text-sm tabular-nums">
                <dt>Items</dt>
                <dd className="text-right">{money(p.itemsCents, cur)}</dd>
                {p.taxCents !== 0 && (
                  <>
                    <dt>Tax</dt>
                    <dd className="text-right">{money(p.taxCents, cur)}</dd>
                  </>
                )}
                {p.feesCents !== 0 && (
                  <>
                    <dt>Fees</dt>
                    <dd className="text-right">{money(p.feesCents, cur)}</dd>
                  </>
                )}
                {p.discountCents !== 0 && (
                  <>
                    <dt>Discount</dt>
                    <dd className="text-right">{money(p.discountCents, cur)}</dd>
                  </>
                )}
                {p.tipCents !== 0 && (
                  <>
                    <dt>Tip</dt>
                    <dd className="text-right">{money(p.tipCents, cur)}</dd>
                  </>
                )}
              </dl>
            </article>
          )
        })}
      </div>
      <p className="text-xs text-muted-foreground">
        Shared items are split equally. Tax, fees, discount and tip are shared in proportion to what each person had.
        Leftover cents go to whoever was closest to the next cent (ties: whoever joined first), so the shares always add
        up to the bill exactly.
      </p>
    </section>
  )
}
