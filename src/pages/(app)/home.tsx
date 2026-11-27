/**
 * /home: start a bill, and see the bills you host (main-room `my-bills`,
 * readable only by their owner). Doubles as the "/bills" page from the plan.
 */

import { useState } from 'react'
import { Link, useNavigate } from 'react-router-dom'
import { AuthOverlay, useAuth, useQuery } from 'deepspace'
import { Badge, Button, useToast } from '../../components/ui'
import { callAction } from '../../lib/actions-client'

type MyBill = { billId: string; title: string; status: string }

export default function HomePage() {
  const { isLoaded, isSignedIn } = useAuth()
  if (!isLoaded) return null
  if (!isSignedIn) {
    return (
      <div className="mx-auto max-w-md space-y-3 p-6 text-center">
        <h1 className="text-2xl font-semibold">Settle</h1>
        <p className="text-sm text-muted-foreground">Sign in to start a bill.</p>
        <AuthOverlay />
      </div>
    )
  }
  return <SignedInHome />
}

function SignedInHome() {
  const navigate = useNavigate()
  const { error } = useToast()
  const [busy, setBusy] = useState(false)
  const { records, status } = useQuery<MyBill>('my-bills', { orderBy: 'createdAt', orderDir: 'desc', limit: 100 })

  async function start() {
    setBusy(true)
    const r = await callAction<{ billId: string }>('createBill')
    setBusy(false)
    if (!r.ok) return error("Couldn't start a bill", r.error)
    navigate(`/b/${r.data.billId}`)
  }

  return (
    <div className="mx-auto max-w-2xl space-y-8 px-4 py-8">
      <section className="space-y-3">
        <h1 className="text-3xl font-semibold tracking-tight">Split a bill</h1>
        <p className="text-muted-foreground">
          Snap the receipt, share the link, everyone taps what they had. Tax and tip are shared fairly, to the cent.
        </p>
        <Button size="lg" onClick={start} loading={busy} data-testid="start-bill">
          Start a bill
        </Button>
      </section>

      <section className="space-y-2" data-testid="my-bills">
        <h2 className="text-sm font-semibold uppercase tracking-wide text-muted-foreground">Bills you host</h2>
        {status === 'loading' ? (
          <p className="text-sm text-muted-foreground">Loading…</p>
        ) : records.length === 0 ? (
          <p className="text-sm text-muted-foreground">None yet.</p>
        ) : (
          <ul className="divide-y divide-border rounded-lg border border-border">
            {records.map((r) => (
              <li key={r.recordId}>
                <Link to={`/b/${r.data.billId}`} className="flex items-center justify-between px-3 py-3 hover:bg-accent">
                  <span className="truncate">{r.data.title}</span>
                  <Badge variant={r.data.status === 'finalized' ? 'success' : 'secondary'} size="sm">
                    {r.data.status === 'finalized' ? 'Settled' : r.data.status === 'draft' ? 'Setting up' : 'Claiming'}
                  </Badge>
                </Link>
              </li>
            ))}
          </ul>
        )}
      </section>
    </div>
  )
}
