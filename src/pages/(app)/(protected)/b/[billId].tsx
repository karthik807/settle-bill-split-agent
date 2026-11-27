/**
 * /b/:billId: the one page for a bill, for host and guests, in every state.
 *
 * It lives under (protected), so opening a shared link asks for sign-in first.
 * Data comes from the bill's own room, `bill:<billId>`, mounted with a
 * RecordScope. Everything here is read-only; changes go through server actions.
 */

import { useState } from 'react'
import { Link, useParams } from 'react-router-dom'
import { RecordScope, usePresenceRoom } from 'deepspace'
import { Badge, Button, useToast } from '../../../../components/ui'
import { billRoomSchemas } from '../../../../schemas/bill-schemas'
import { billScopeId, isBillId } from '../../../../lib/bill-ids'
import { money } from '../../../../lib/format'
import { useBill, type BillState } from '../../../../components/bill/useBill'
import { HostSetup } from '../../../../components/bill/HostSetup'
import { ClaimBoard } from '../../../../components/bill/ClaimBoard'
import { Results } from '../../../../components/bill/Results'
import type { BillStatus } from '../../../../lib/bill-types'

export default function BillPage() {
  const { billId } = useParams()
  if (!isBillId(billId)) return <NotFound />
  return (
    <RecordScope roomId={billScopeId(billId)} schemas={billRoomSchemas}>
      <BillScreen billId={billId} />
    </RecordScope>
  )
}

const STATUS: Record<BillStatus, { label: string; variant: 'secondary' | 'success' | 'warning' | 'info' }> = {
  draft: { label: 'Setting up', variant: 'secondary' },
  open: { label: 'Claiming', variant: 'info' },
  needs_fix: { label: 'Being fixed', variant: 'warning' },
  finalizing: { label: 'Locking…', variant: 'warning' },
  finalized: { label: 'Settled', variant: 'success' },
}

function BillScreen({ billId }: { billId: string }) {
  const bill = useBill(billId)
  const [editing, setEditing] = useState(false)
  const { ready, meta, isHost, joinError } = bill

  if (!ready) return <div className="p-6 text-muted-foreground" data-testid="bill-loading">Loading bill…</div>
  if (!meta) return <NotFound />

  const s = STATUS[meta.status]
  const showSetup = isHost && (meta.status === 'draft' || meta.status === 'needs_fix' || (meta.status === 'open' && editing))
  const showClaims = meta.status === 'open' || meta.status === 'needs_fix' || meta.status === 'finalizing'

  return (
    <div className="mx-auto max-w-2xl space-y-6 px-4 py-6" data-testid="bill-view" data-status={meta.status}>
      <header className="space-y-2">
        <div className="flex items-start justify-between gap-3">
          <div className="min-w-0">
            <h1 className="truncate text-2xl font-semibold" data-testid="bill-title">{meta.title}</h1>
            <p className="text-sm text-muted-foreground">
              Hosted by {isHost ? 'you' : meta.hostName}
              {meta.printedTotalCents !== null && <> · {money(meta.printedTotalCents, meta.currency)}</>}
            </p>
          </div>
          <Badge variant={s.variant} data-testid="bill-status">{s.label}</Badge>
        </div>
        <HereNow billId={billId} bill={bill} />
        {isHost && meta.status === 'open' && (
          <div className="flex flex-wrap gap-2">
            <ShareLink billId={billId} />
            <Button variant="outline" size="sm" onClick={() => setEditing((e) => !e)} data-testid="toggle-edit">
              {editing ? 'Done editing' : 'Edit bill'}
            </Button>
          </div>
        )}
        {joinError && <p className="text-sm text-destructive">{joinError}</p>}
      </header>

      {showSetup && <HostSetup billId={billId} bill={bill} />}
      {!isHost && meta.status === 'draft' && <GuestWaiting bill={bill} />}
      {showClaims && <ClaimBoard billId={billId} bill={bill} />}
      {meta.status === 'finalized' && <Results billId={billId} bill={bill} />}
    </div>
  )
}

/** Who has the bill open right now (in-memory presence, nothing stored). */
function HereNow({ billId, bill }: { billId: string; bill: BillState }) {
  const { peers, connected } = usePresenceRoom(billScopeId(billId))
  const names = [...new Map(peers.map((p) => [p.userId, p.userName])).entries()]
  const joined = bill.people.length
  return (
    <p className="text-xs text-muted-foreground" data-testid="here-now">
      {connected ? <span className="text-success">●</span> : <span>○</span>} {joined} in this bill
      {names.length > 0 && <> · here now: you, {names.map(([uid, n]) => bill.people.find((p) => p.userId === uid)?.displayName || n || 'Guest').join(', ')}</>}
    </p>
  )
}

function ShareLink({ billId }: { billId: string }) {
  const { success, error } = useToast()
  const url = `${window.location.origin}/b/${billId}`
  return (
    <Button
      size="sm"
      data-testid="copy-link"
      onClick={async () => {
        try {
          await navigator.clipboard.writeText(url)
          success('Link copied', 'Send it to the group. They sign in, then tap what they had.')
        } catch {
          error('Copy failed', url)
        }
      }}
    >
      Copy invite link
    </Button>
  )
}

function GuestWaiting({ bill }: { bill: BillState }) {
  return (
    <section className="space-y-3" data-testid="guest-waiting">
      <p className="rounded-md bg-muted px-3 py-2 text-sm">
        {bill.meta?.hostName} is still setting up the bill. You can claim items as soon as it's shared.
      </p>
      <ul className="divide-y divide-border rounded-lg border border-border text-sm">
        {bill.items.map((it) => (
          <li key={it.recordId} className="flex justify-between px-3 py-2" data-testid="preview-item">
            <span>{it.data.name}</span>
            <span className="tabular-nums">{money(it.data.lineTotalCents, bill.meta?.currency)}</span>
          </li>
        ))}
      </ul>
    </section>
  )
}

function NotFound() {
  return (
    <div className="mx-auto max-w-md space-y-3 p-6 text-center" data-testid="bill-not-found">
      <h1 className="text-xl font-semibold">Bill not found</h1>
      <p className="text-sm text-muted-foreground">Check the link with whoever sent it.</p>
      <Link to="/home" className="text-sm underline">Go to my bills</Link>
    </div>
  )
}
