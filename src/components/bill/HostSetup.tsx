/**
 * Host-only: scan or type the receipt, fix it until it adds up, then share.
 * Every save is a server action; the live records then update this view.
 */

import { useRef, useState } from 'react'
import { useR2Files } from 'deepspace'
import { Button, Input, Label, useToast } from '../ui'
import { callAction } from '../../lib/actions-client'
import { formatCents, parseCents } from '../../lib/money'
import { money } from '../../lib/format'
import { shrinkPhoto } from '../../lib/image'
import type { BillState } from './useBill'

export function HostSetup({ billId, bill }: { billId: string; bill: BillState }) {
  const { meta, items, derived } = bill
  if (!meta || !derived) return null
  const cur = meta.currency
  const editable = meta.status === 'draft' || meta.status === 'open' || meta.status === 'needs_fix'

  return (
    <section className="space-y-6" data-testid="host-setup">
      {meta.status === 'draft' && <ReceiptScan billId={billId} bill={bill} />}

      <div className="space-y-2">
        <h2 className="text-sm font-semibold uppercase tracking-wide text-muted-foreground">Items</h2>
        <div className="divide-y divide-border rounded-lg border border-border">
          {items.map((it) => (
            <ItemRow key={it.recordId} billId={billId} itemId={it.recordId} item={it.data} disabled={!editable} />
          ))}
          {editable && <ItemRow billId={billId} disabled={false} />}
        </div>
      </div>

      {/* Re-mount (fresh form values) whenever a scan finishes and rewrites the charges. */}
      <Charges key={String(meta.extraction?.at ?? 0)} billId={billId} bill={bill} disabled={!editable} />

      <ValidationBanner bill={bill} />

      {meta.status !== 'open' && editable && <OpenButton billId={billId} ok={derived.validation.ok} />}
      {cur === null && <p className="text-xs text-muted-foreground">Amounts shown in dollars.</p>}
    </section>
  )
}

function ReceiptScan({ billId, bill }: { billId: string; bill: BillState }) {
  const meta = bill.meta!
  const input = useRef<HTMLInputElement>(null)
  const [busy, setBusy] = useState(false)
  const { error, success, warning } = useToast()
  const { getUrl } = useR2Files()
  const ex = meta.extraction

  async function onFile(file: File | undefined) {
    if (!file) return
    setBusy(true)
    try {
      const img = await shrinkPhoto(file)
      const r = await callAction<{ items: number; valid: boolean; diffCents: number; warnings: string[] }>(
        'extractReceipt',
        { billId, imageBase64: img.base64, mediaType: img.mediaType },
      )
      if (!r.ok) error("Couldn't read the receipt", r.error)
      else if (r.data.valid) success(`Read ${r.data.items} items`, 'Everything adds up. Check the items, then share.')
      else warning(`Read ${r.data.items} items`, "It doesn't add up yet. Fix the items or charges below.")
    } catch (e) {
      error('Photo problem', e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(false)
      if (input.current) input.current.value = ''
    }
  }

  return (
    <div className="rounded-lg border border-dashed border-border p-4" data-testid="receipt-scan">
      <div className="flex flex-wrap items-center gap-3">
        <Button onClick={() => input.current?.click()} loading={busy || ex?.status === 'running'}>
          {busy ? 'Reading receipt…' : meta.receiptKey ? 'Scan again' : 'Scan a receipt'}
        </Button>
        <span className="text-sm text-muted-foreground">or type the items below.</span>
        <input
          ref={input}
          type="file"
          accept="image/*"
          capture="environment"
          className="hidden"
          data-testid="receipt-input"
          onChange={(e) => onFile(e.target.files?.[0])}
        />
      </div>
      {ex?.status === 'failed' && <p className="mt-3 text-sm text-destructive">{ex.error} Enter the items by hand.</p>}
      {ex?.status === 'done' && (ex.warnings?.length ?? 0) > 0 && (
        <ul className="mt-3 list-disc pl-5 text-sm text-muted-foreground" data-testid="extraction-warnings">
          {ex.warnings!.map((w, i) => (
            <li key={i}>{w}</li>
          ))}
        </ul>
      )}
      {meta.receiptKey && (
        <details className="mt-3 text-sm">
          <summary className="cursor-pointer text-muted-foreground">Show the photo (only you can see it)</summary>
          <ReceiptImage src={getUrl(meta.receiptKey)} />
        </details>
      )}
    </div>
  )
}

/**
 * The host's private photo. In 2 of ~9 deployed test runs the first load came
 * back empty and the cause wasn't found (NOTES.md), so retry once after 1s.
 */
function ReceiptImage({ src }: { src: string }) {
  const [attempt, setAttempt] = useState(0)
  const [failed, setFailed] = useState(false)
  if (failed) {
    return (
      <p className="mt-2 text-sm text-muted-foreground" data-testid="photo-error">
        Couldn't load the photo. The items above are unaffected.
      </p>
    )
  }
  const url = attempt === 0 ? src : `${src}${src.includes('?') ? '&' : '?'}retry=${attempt}`
  return (
    <img
      src={url}
      alt="Receipt"
      className="mt-2 max-h-112 rounded border border-border"
      onError={() => {
        if (attempt < 1) setTimeout(() => setAttempt((a) => a + 1), 1000)
        else setFailed(true)
      }}
    />
  )
}

function ItemRow({
  billId,
  itemId,
  item,
  disabled,
}: {
  billId: string
  itemId?: string
  item?: { name: string; quantity: number; lineTotalCents: number }
  disabled: boolean
}) {
  const [name, setName] = useState(item?.name ?? '')
  const [qty, setQty] = useState(String(item?.quantity ?? 1))
  const [price, setPrice] = useState(item ? formatCents(item.lineTotalCents) : '')
  const [busy, setBusy] = useState(false)
  const { error } = useToast()

  const cents = parseCents(price)
  const q = Number(qty)
  const dirty = !item || name !== item.name || q !== item.quantity || cents !== item.lineTotalCents
  const valid = name.trim().length > 0 && cents !== null && cents >= 0 && Number.isFinite(q) && q > 0

  async function save() {
    if (!valid || !dirty) return
    setBusy(true)
    const r = await callAction('upsertItem', { billId, itemId, name: name.trim(), quantity: q, lineTotalCents: cents })
    setBusy(false)
    if (!r.ok) return error("Couldn't save item", r.error)
    if (!item) {
      setName('')
      setQty('1')
      setPrice('')
    }
  }
  async function remove() {
    if (!itemId) return
    setBusy(true)
    const r = await callAction('deleteItem', { billId, itemId })
    setBusy(false)
    if (!r.ok) error("Couldn't delete item", r.error)
  }

  return (
    <form
      className="flex flex-wrap items-center gap-2 p-2 sm:flex-nowrap"
      data-testid={item ? 'edit-item' : 'new-item'}
      onSubmit={(e) => {
        e.preventDefault()
        void save()
      }}
    >
      <Input
        aria-label="Item name"
        placeholder={item ? '' : 'Add an item…'}
        value={name}
        disabled={disabled || busy}
        onChange={(e) => setName(e.target.value)}
        className="min-w-0 basis-full sm:basis-auto sm:flex-1"
      />
      <Input
        aria-label="Quantity"
        inputMode="decimal"
        value={qty}
        disabled={disabled || busy}
        onChange={(e) => setQty(e.target.value)}
        className="w-16"
      />
      <Input
        aria-label="Line price"
        inputMode="decimal"
        placeholder="0.00"
        value={price}
        disabled={disabled || busy}
        onChange={(e) => setPrice(e.target.value)}
        className="min-w-0 flex-1 text-right tabular-nums sm:w-28 sm:flex-none"
        aria-invalid={price !== '' && cents === null}
      />
      {!disabled && (
        <>
          <Button type="submit" size="sm" variant={item ? 'outline' : 'default'} disabled={!valid || !dirty} loading={busy}>
            {item ? 'Save' : 'Add'}
          </Button>
          {item && (
            <Button type="button" size="sm" variant="ghost" className="min-w-11" onClick={remove} disabled={busy} aria-label={`Delete ${item.name}`}>
              ✕
            </Button>
          )}
        </>
      )}
    </form>
  )
}

function Charges({ billId, bill, disabled }: { billId: string; bill: BillState; disabled: boolean }) {
  const meta = bill.meta!
  const init = (c: number | null | undefined) => (c === null || c === undefined ? '' : formatCents(c))
  const [f, setF] = useState({
    title: meta.title,
    tax: init(meta.taxCents),
    fees: init(meta.feesCents),
    discount: init(meta.discountCents),
    printedTip: init(meta.printedTipCents),
    total: init(meta.printedTotalCents),
    tipMode: meta.extraTipMode,
    // percent is stored in basis points; parseCents("18") === 1800 === 18%
    tipValue: meta.extraTipMode === 'none' ? '' : formatCents(meta.extraTipValue),
  })
  const [busy, setBusy] = useState(false)
  const { error, success } = useToast()

  const toCents = (s: string) => (s.trim() === '' ? 0 : parseCents(s))
  const parsed = {
    taxCents: toCents(f.tax),
    feesCents: toCents(f.fees),
    discountCents: toCents(f.discount),
    printedTipCents: toCents(f.printedTip),
    printedTotalCents: f.total.trim() === '' ? null : parseCents(f.total),
    extraTipValue: f.tipMode === 'none' ? 0 : parseCents(f.tipValue || '0'),
  }
  const bad = Object.entries(parsed).some(([k, v]) => v === null && k !== 'printedTotalCents') ||
    (f.total.trim() !== '' && parsed.printedTotalCents === null)

  async function save() {
    setBusy(true)
    const r = await callAction('setCharges', {
      billId,
      title: f.title,
      ...parsed,
      extraTipMode: f.tipMode,
    })
    setBusy(false)
    if (!r.ok) error("Couldn't save", r.error)
    else success('Saved')
  }

  const field = (key: keyof typeof f, label: string, testid: string) => (
    <div className="space-y-1">
      <Label htmlFor={testid}>{label}</Label>
      <Input
        id={testid}
        data-testid={testid}
        inputMode="decimal"
        value={f[key] as string}
        disabled={disabled || busy}
        onChange={(e) => setF({ ...f, [key]: e.target.value })}
        className="text-right tabular-nums"
      />
    </div>
  )

  return (
    <form
      className="space-y-3"
      data-testid="charges"
      onSubmit={(e) => {
        e.preventDefault()
        void save()
      }}
    >
      <h2 className="text-sm font-semibold uppercase tracking-wide text-muted-foreground">From the receipt</h2>
      <div className="space-y-1">
        <Label htmlFor="bill-title">Bill name</Label>
        <Input id="bill-title" value={f.title} disabled={disabled || busy} onChange={(e) => setF({ ...f, title: e.target.value })} />
      </div>
      <div className="grid grid-cols-2 gap-3 sm:grid-cols-5">
        {field('tax', 'Tax', 'tax')}
        {field('fees', 'Fees', 'fees')}
        {field('discount', 'Discount', 'discount')}
        {field('printedTip', 'Printed tip', 'printed-tip')}
        {field('total', 'Printed total', 'printed-total')}
      </div>
      <h2 className="pt-2 text-sm font-semibold uppercase tracking-wide text-muted-foreground">Extra tip (on top)</h2>
      <div className="flex flex-wrap items-end gap-3">
        <div className="flex gap-1" role="radiogroup" aria-label="Extra tip">
          {(['none', 'percent', 'amount'] as const).map((m) => (
            <Button
              key={m}
              type="button"
              size="sm"
              role="radio"
              className="min-w-11"
              aria-checked={f.tipMode === m}
              variant={f.tipMode === m ? 'default' : 'outline'}
              disabled={disabled || busy}
              onClick={() => setF({ ...f, tipMode: m })}
            >
              {m === 'none' ? 'None' : m === 'percent' ? '%' : '$'}
            </Button>
          ))}
        </div>
        {f.tipMode !== 'none' && (
          <div className="w-28">{field('tipValue', f.tipMode === 'percent' ? 'Percent' : 'Amount', 'extra-tip')}</div>
        )}
        <Button type="submit" variant="outline" disabled={disabled || bad} loading={busy} data-testid="save-charges">
          Save
        </Button>
      </div>
      {bad && <p className="text-sm text-destructive">Use amounts like 12.34 (at most 2 decimals).</p>}
    </form>
  )
}

export function ValidationBanner({ bill }: { bill: BillState }) {
  const { meta, derived } = bill
  if (!meta || !derived) return null
  const v = derived.validation
  const cur = meta.currency
  if (v.ok) {
    return (
      <p className="rounded-md bg-success/15 px-3 py-2 text-sm text-foreground" data-testid="validation" data-ok="true">
        ✓ Items and charges add up to the receipt total, {money(meta.printedTotalCents!, cur)}
        {derived.extraTip > 0 && <> (+ {money(derived.extraTip, cur)} extra tip)</>}.
      </p>
    )
  }
  const diff = v.diffCents
  return (
    <div className="rounded-md bg-warning/20 px-3 py-2 text-sm text-foreground" data-testid="validation" data-ok="false">
      {Number.isFinite(diff) ? (
        <p>
          ✗ Off by <strong>{money(Math.abs(diff), cur)}</strong>: items and charges come to{' '}
          {money(v.computedTotalCents, cur)}, the receipt says {money(meta.printedTotalCents ?? 0, cur)}.
        </p>
      ) : (
        <p>✗ {v.problems.join('; ')}.</p>
      )}
      <p className="text-muted-foreground">You can't share until it adds up exactly.</p>
    </div>
  )
}

function OpenButton({ billId, ok }: { billId: string; ok: boolean }) {
  const [busy, setBusy] = useState(false)
  const { error } = useToast()
  return (
    <Button
      size="lg"
      className="w-full"
      disabled={!ok}
      loading={busy}
      data-testid="open-bill"
      onClick={async () => {
        setBusy(true)
        const r = await callAction('openBill', { billId })
        setBusy(false)
        if (!r.ok) error("Can't share yet", r.error)
      }}
    >
      Share for claiming
    </Button>
  )
}
