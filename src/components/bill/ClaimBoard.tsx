/**
 * The live claiming screen (status open / needs_fix).
 *
 * Tapping an item asks the server to set YOUR claim to on or off. The tick you
 * see comes from the live `bill-claims` rows, so everyone sees the same truth.
 * While a tap is in flight we show a spinner on that row (no fake ticks).
 */

import { useState } from 'react'
import { Badge, Button, ConfirmModal, useToast } from '../ui'
import { callAction } from '../../lib/actions-client'
import { money } from '../../lib/format'
import type { BillState } from './useBill'

export function ClaimBoard({ billId, bill }: { billId: string; bill: BillState }) {
  const { meta, items, derived, userId, isHost, nameOf, joined } = bill
  const [pending, setPending] = useState<Set<string>>(new Set())
  const [confirm, setConfirm] = useState(false)
  const [finalizing, setFinalizing] = useState(false)
  const { error, warning } = useToast()
  if (!meta || !derived) return null
  const cur = meta.currency
  const paused = meta.status !== 'open'

  async function toggle(itemId: string, mine: boolean) {
    setPending((p) => new Set(p).add(itemId))
    const r = await callAction('setClaim', { billId, itemId, claimed: !mine })
    setPending((p) => {
      const n = new Set(p)
      n.delete(itemId)
      return n
    })
    if (!r.ok) (r.code === 'locked' ? warning : error)("That tap didn't go through", r.error)
  }

  async function finalize() {
    setFinalizing(true)
    const r = await callAction('finalizeBill', { billId })
    setFinalizing(false)
    setConfirm(false)
    if (!r.ok) error("Can't finalize yet", r.error)
  }

  const mine = derived.preview?.people.find((p) => p.userId === userId)
  const unclaimed = derived.preview?.unclaimedItemIds.length ?? 0

  return (
    <section className="space-y-4" data-testid="claim-board">
      {paused && (
        <p className="rounded-md bg-warning/20 px-3 py-2 text-sm" data-testid="paused">
          The host is fixing the bill. Claiming is paused until it adds up again.
        </p>
      )}
      <p className="text-sm text-muted-foreground">Tap everything you had. Shared items are split equally.</p>
      <ul className="divide-y divide-border rounded-lg border border-border">
        {items.map((it) => {
          const claimers = derived.claimersOf.get(it.recordId) ?? []
          const isMine = !!userId && claimers.includes(userId)
          const busy = pending.has(it.recordId)
          return (
            <li key={it.recordId}>
              <button
                type="button"
                data-testid="claim-item"
                data-item-name={it.data.name}
                data-mine={isMine}
                aria-pressed={isMine}
                disabled={paused || busy || !joined}
                onClick={() => toggle(it.recordId, isMine)}
                className={`flex w-full items-center gap-3 px-3 py-3 text-left transition-colors disabled:cursor-not-allowed ${
                  isMine ? 'bg-primary/10' : 'hover:bg-accent'
                }`}
              >
                <span
                  aria-hidden
                  className={`flex h-6 w-6 shrink-0 items-center justify-center rounded-full border text-xs ${
                    isMine ? 'border-primary bg-primary text-primary-foreground' : 'border-border'
                  }`}
                >
                  {busy ? '…' : isMine ? '✓' : ''}
                </span>
                <span className="min-w-0 flex-1">
                  <span className="block truncate font-medium">
                    {it.data.quantity !== 1 && <span className="text-muted-foreground">{it.data.quantity}× </span>}
                    {it.data.name}
                  </span>
                  <span className="mt-0.5 flex flex-wrap gap-1" data-testid="claimers">
                    {claimers.length === 0 ? (
                      <Badge variant="warning" size="sm">Unclaimed</Badge>
                    ) : (
                      claimers.map((u) => (
                        <Badge key={u} variant={u === userId ? 'default' : 'secondary'} size="sm">
                          {u === userId ? 'You' : nameOf(u)}
                        </Badge>
                      ))
                    )}
                    {claimers.length > 1 && (
                      <span className="text-xs text-muted-foreground">
                        split {claimers.length} ways
                      </span>
                    )}
                  </span>
                </span>
                <span className="tabular-nums">{money(it.data.lineTotalCents, cur)}</span>
              </button>
            </li>
          )
        })}
      </ul>

      <div className="sticky bottom-0 -mx-4 border-t border-border bg-background/95 px-4 py-3 backdrop-blur sm:mx-0 sm:rounded-lg sm:border">
        <div className="flex items-center justify-between gap-3">
          <div>
            <div className="text-xs text-muted-foreground">Your total so far (incl. tax &amp; tip)</div>
            <div className="text-2xl font-semibold tabular-nums" data-testid="my-total">
              {money(mine?.totalCents ?? 0, cur)}
            </div>
            <div className="text-xs text-muted-foreground" data-testid="unclaimed-count">
              {unclaimed === 0 ? 'Everything is claimed' : `${unclaimed} item${unclaimed === 1 ? '' : 's'} unclaimed`}
            </div>
          </div>
          {isHost && (
            <Button
              onClick={() => setConfirm(true)}
              disabled={paused || unclaimed > 0}
              data-testid="finalize"
              title={unclaimed > 0 ? 'Every item needs at least one person' : undefined}
            >
              Finalize
            </Button>
          )}
        </div>
      </div>

      <ConfirmModal
        open={confirm}
        onClose={() => setConfirm(false)}
        onConfirm={finalize}
        loading={finalizing}
        title="Lock the bill?"
        description="Everyone's totals will be frozen and nobody can change their claims."
        confirmText="Finalize"
      />
    </section>
  )
}
