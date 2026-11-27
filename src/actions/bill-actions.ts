/**
 * Settle server actions: the ONLY code that writes bill data.
 *
 * Each action is POST /api/actions/<name>. Before it runs, the route has
 * verified the caller's login token, so `ctx.userId` is trustworthy. Nothing
 * else from the request is: every id, amount and flag in `ctx.params` is
 * validated here.
 *
 * Tools run with RBAC OFF, so EVERY action does its own authorization:
 *   host-only actions    → caller must equal bill.hostId
 *   setClaim             → the claim row is ALWAYS keyed to ctx.userId, so a
 *                          guest can only ever add/remove their OWN claim
 *   state rules          → e.g. no claiming unless status === 'open'
 *
 * Bill status:  draft → open ⇄ needs_fix → finalizing → finalized
 *   draft       host is setting up (extract / type items); guests can't claim
 *   open        numbers add up; guests claim
 *   needs_fix   the host edited and the numbers stopped adding up; claims pause
 *   finalizing  finalize is taking the snapshot (or crashed mid-way; retryable)
 *   finalized   locked; bill-meta.result is the only truth from now on
 */

import { appFiles } from 'deepspace/worker'
import type { ActionContext, ActionResult, ActionTools } from 'deepspace/worker'
import type { Env } from '../../worker'
import { MAX_CENTS, allocate, tipFromPercent, validateBill } from '../lib/money'
import {
  EXTRACTION_INSTRUCTIONS,
  EXTRACTION_MODEL,
  EXTRACTION_SYSTEM,
  MAX_ITEMS,
  parseExtraction,
  responseText,
} from '../lib/receipt'
import type { BillMeta, BillResult, Claim, Item, Person } from '../lib/bill-types'
import { billRoomId, createRoomTools } from '../server/room-tools'
import { emailMyShareCore } from './email-share'

type Ctx = ActionContext<Env>
type Rec<T> = { recordId: string; data: T; createdBy?: string }

export const MAX_PEOPLE = 50
/** Receipt extractions per host per UTC day (they're billed to the app owner). */
export const DAILY_EXTRACTIONS = 20
/** ~1.5 MB decoded. The browser shrinks photos far below this. */
const MAX_IMAGE_BASE64 = 2_000_000
const IMAGE_TYPES = new Set(['image/jpeg', 'image/png', 'image/webp'])

const fail = (error: string, code?: string): ActionResult =>
  ({ success: false, error, ...(code ? { code } : {}) }) as ActionResult
const ok = <T>(data: T): ActionResult<T> => ({ success: true, data })

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

/** Every page of a query (one page is ≤50 rows / ~30KB by default). */
async function queryAll<T>(tools: ActionTools, collection: string, where?: Record<string, unknown>) {
  const out: Rec<T>[] = []
  let offset: number | undefined = 0
  for (let page = 0; page < 50 && offset !== undefined; page++) {
    // `offset` is accepted by the room's records.query tool; the ActionTools
    // type just doesn't list it, hence the widened call.
    const query = tools.query as (c: string, o: Record<string, unknown>) => ReturnType<ActionTools['query']>
    const r = await query(collection, { ...(where ? { where } : {}), limit: 200, offset })
    if (!r.success) throw new Error(`query ${collection} failed: ${r.error}`)
    const data = r.data as { records: Rec<T>[]; nextOffset?: number }
    out.push(...data.records)
    offset = typeof data.nextOffset === 'number' && data.records.length > 0 ? data.nextOffset : undefined
  }
  return out
}

function int(v: unknown, lo: number, hi: number): number | null {
  return typeof v === 'number' && Number.isSafeInteger(v) && v >= lo && v <= hi ? v : null
}

function cleanText(v: unknown, max: number): string | null {
  if (typeof v !== 'string') return null
  const s = v.replace(/[\u0000-\u001f\u007f]/g, ' ').trim()
  return s.length > 0 ? s.slice(0, max) : null
}

/** Open a bill room from untrusted params. */
async function loadBill(ctx: Ctx): Promise<{ room: ActionTools; billId: string; bill: BillMeta } | ActionResult> {
  const roomId = billRoomId(ctx.params.billId)
  if (!roomId) return fail('Unknown bill.', 'not_found')
  const billId = ctx.params.billId as string
  const room = createRoomTools(ctx.env, ctx.userId, ctx.callerJwt, roomId)
  const got = await room.get<BillMeta>('bill-meta', billId)
  if (!got.success) return fail('Unknown bill.', 'not_found')
  return { room, billId, bill: got.data.record.data }
}

const isResult = (v: unknown): v is ActionResult =>
  !!v && typeof v === 'object' && 'success' in (v as Record<string, unknown>)

async function loadHostBill(ctx: Ctx) {
  const loaded = await loadBill(ctx)
  if (isResult(loaded)) return loaded
  if (loaded.bill.hostId !== ctx.userId) return fail('Only the host can do that.', 'forbidden')
  return loaded
}

const EDITABLE = new Set<BillMeta['status']>(['draft', 'open', 'needs_fix'])

function extraTipCents(bill: BillMeta, itemsSubtotal: number): number {
  if (bill.extraTipMode === 'percent') return tipFromPercent(itemsSubtotal, bill.extraTipValue ?? 0)
  if (bill.extraTipMode === 'amount') return bill.extraTipValue ?? 0
  return 0
}

function validation(bill: BillMeta, items: Rec<Item>[]) {
  if (bill.printedTotalCents === null || bill.printedTotalCents === undefined) {
    return { ok: false, computedTotalCents: NaN, diffCents: NaN, problems: ['enter the receipt total'] }
  }
  return validateBill({
    items: items.map((i) => ({ lineTotalCents: i.data.lineTotalCents })),
    taxCents: bill.taxCents ?? 0,
    feesCents: bill.feesCents ?? 0,
    discountCents: bill.discountCents ?? 0,
    printedTipCents: bill.printedTipCents ?? 0,
    printedTotalCents: bill.printedTotalCents,
  })
}

/** After a host edit: an open bill that no longer adds up pauses as needs_fix (and back). */
async function refreshStatus(room: ActionTools, billId: string) {
  const got = await room.get<BillMeta>('bill-meta', billId)
  if (!got.success) return
  const bill = got.data.record.data
  if (bill.status !== 'open' && bill.status !== 'needs_fix') return
  const items = await queryAll<Item>(room, 'bill-items')
  const next = validation(bill, items).ok ? 'open' : 'needs_fix'
  if (next !== bill.status) await room.update('bill-meta', billId, { status: next })
}

async function setMyBillsStatus(ctx: Ctx, billId: string, patch: Record<string, unknown>) {
  const main = ctx.tools // main room
  const rows = await queryAll<{ billId: string }>(main, 'my-bills', { billId })
  for (const r of rows) await main.update('my-bills', r.recordId, patch)
}

// ---------------------------------------------------------------------------
// Host actions
// ---------------------------------------------------------------------------

/** Start a new bill. The id is made HERE, never by the browser. */
async function createBill(ctx: Ctx): Promise<ActionResult> {
  const billId = crypto.randomUUID()
  const roomId = billRoomId(billId)!
  const room = createRoomTools(ctx.env, ctx.userId, ctx.callerJwt, roomId)

  const me = await ctx.tools.get<{ name?: string }>('users', ctx.userId)
  const hostName = (me.success && cleanText(me.data.record.data.name, 60)) || 'Host'

  const meta: BillMeta = {
    hostId: ctx.userId,
    hostName,
    title: 'New bill',
    currency: null,
    status: 'draft',
    taxCents: 0,
    feesCents: 0,
    discountCents: 0,
    printedTipCents: 0,
    printedTotalCents: null,
    extraTipMode: 'none',
    extraTipValue: 0,
    receiptKey: null,
    extraction: null,
    result: null,
    finalizedAt: null,
    emailStatus: null,
  }
  const created = await room.create('bill-meta', meta as unknown as Record<string, unknown>, billId)
  if (!created.success) return created
  await room.create(
    'bill-people',
    { userId: ctx.userId, displayName: hostName, joinedAt: Date.now(), isHost: true },
    ctx.userId,
  )
  await ctx.tools.create('my-bills', { billId, title: meta.title, status: 'draft' })
  return ok({ billId })
}

/**
 * Store the receipt photo privately and ask the vision model to transcribe it.
 * Failure is never fatal: the host can always type items by hand.
 */
async function extractReceipt(ctx: Ctx): Promise<ActionResult> {
  const loaded = await loadHostBill(ctx)
  if (isResult(loaded)) return loaded
  const { room, billId, bill } = loaded
  if (bill.status !== 'draft') return fail('Receipts can only be scanned before the bill is shared.', 'wrong_state')

  const mediaType = ctx.params.mediaType
  const data = ctx.params.imageBase64
  if (typeof mediaType !== 'string' || !IMAGE_TYPES.has(mediaType)) return fail('Use a JPEG, PNG or WebP photo.')
  if (typeof data !== 'string' || data.length === 0 || data.length > MAX_IMAGE_BASE64 || !/^[A-Za-z0-9+/]+=*$/.test(data)) {
    return fail('That photo is too large or not a valid image.')
  }

  // Spend cap (the owner pays). Counted per attempt, before the call.
  const day = new Date().toISOString().slice(0, 10)
  const usageId = `${ctx.userId}:${day}`
  const usage = await ctx.tools.get<{ count?: number }>('extraction-usage', usageId)
  const used = usage.success ? (usage.data.record.data.count ?? 0) : 0
  if (used >= DAILY_EXTRACTIONS) {
    return fail(`Daily scan limit reached (${DAILY_EXTRACTIONS}). Enter items by hand.`, 'rate_limited')
  }
  await ctx.tools.create('extraction-usage', { userId: ctx.userId, day, count: used + 1 }, usageId)

  await room.update('bill-meta', billId, { extraction: { status: 'running', at: Date.now() } })

  // 1. Keep the photo in the HOST's private folder (key chosen by the server).
  let receiptKey: string | null = null
  try {
    const ext = mediaType === 'image/png' ? 'png' : mediaType === 'image/webp' ? 'webp' : 'jpg'
    const bytes = Uint8Array.from(atob(data), (ch) => ch.charCodeAt(0))
    const stored = await appFiles(ctx.env, { scope: 'self', userId: ctx.userId }).upload(
      new Blob([bytes], { type: mediaType }),
      { key: `receipts/${billId}.${ext}`, name: `receipt-${billId}.${ext}` },
    )
    receiptKey = stored.key
  } catch (e) {
    // Not fatal: extraction still works from the bytes we already have.
    console.warn(`[extractReceipt] storing photo failed: ${e instanceof Error ? e.message : String(e)}`)
  }

  // 2. Ask the model to transcribe (never to calculate).
  const res = await ctx.tools.integration<unknown>('anthropic/chat-completion', {
    model: EXTRACTION_MODEL,
    max_tokens: 4000,
    temperature: 0,
    system: EXTRACTION_SYSTEM,
    messages: [
      {
        role: 'user',
        content: [
          { type: 'image', source: { type: 'base64', media_type: mediaType, data } },
          { type: 'text', text: EXTRACTION_INSTRUCTIONS },
        ],
      },
    ],
  })
  const failed = async (error: string) => {
    await room.update('bill-meta', billId, {
      receiptKey,
      extraction: { status: 'failed', error, model: EXTRACTION_MODEL, at: Date.now() },
    })
    return fail(`${error} You can enter the items by hand.`, 'extraction_failed')
  }
  if (!res.success) return failed('The receipt reader is unavailable right now.')
  const text = responseText(res.data)
  if (!text) return failed('The receipt reader returned nothing.')
  const parsed = parseExtraction(text)
  if (!parsed.ok) return failed(parsed.error)
  const x = parsed.value
  if (x.items.length === 0) return failed('No items could be read from that photo.')

  // 3. Replace previously EXTRACTED items (keep anything the host typed).
  const old = await queryAll<Item>(room, 'bill-items', { source: 'llm' })
  for (const r of old) await room.remove('bill-items', r.recordId)
  const kept = await queryAll<Item>(room, 'bill-items')
  let position = kept.reduce((m, r) => Math.max(m, r.data.position ?? 0), 0)
  for (const it of x.items.slice(0, MAX_ITEMS - kept.length)) {
    await room.create('bill-items', {
      name: it.name,
      quantity: it.quantity,
      unitPriceCents: it.unitPriceCents,
      lineTotalCents: it.lineTotalCents,
      position: ++position,
      source: 'llm',
    })
  }

  const patch: Partial<BillMeta> = {
    title: x.merchant ?? bill.title,
    currency: x.currency,
    taxCents: x.taxCents,
    feesCents: x.feesCents,
    discountCents: x.discountCents,
    printedTipCents: x.printedTipCents,
    printedTotalCents: x.printedTotalCents,
    receiptKey,
    extraction: { status: 'done', model: EXTRACTION_MODEL, warnings: x.warnings, at: Date.now() },
  }
  await room.update('bill-meta', billId, patch)
  if (x.merchant) await setMyBillsStatus(ctx, billId, { title: x.merchant })

  const items = await queryAll<Item>(room, 'bill-items')
  const v = validation({ ...bill, ...patch } as BillMeta, items)
  return ok({ items: items.length, valid: v.ok, diffCents: v.diffCents, warnings: x.warnings })
}

/** Add or edit one item (manual entry works with no LLM at all). */
async function upsertItem(ctx: Ctx): Promise<ActionResult> {
  const loaded = await loadHostBill(ctx)
  if (isResult(loaded)) return loaded
  const { room, billId, bill } = loaded
  if (!EDITABLE.has(bill.status)) return fail('This bill is locked.', 'wrong_state')

  const name = cleanText(ctx.params.name, 120)
  const lineTotalCents = int(ctx.params.lineTotalCents, 0, MAX_CENTS)
  const quantity = ctx.params.quantity === undefined ? 1 : ctx.params.quantity
  const unit = ctx.params.unitPriceCents ?? null
  if (!name) return fail('Give the item a name.')
  if (lineTotalCents === null) return fail('Enter a price (whole cents, not negative).')
  if (typeof quantity !== 'number' || !Number.isFinite(quantity) || quantity <= 0 || quantity > 10_000) {
    return fail('Quantity must be a positive number.')
  }
  if (unit !== null && int(unit, 0, MAX_CENTS) === null) return fail('Unit price must be whole cents.')

  const items = await queryAll<Item>(room, 'bill-items')
  const itemId = ctx.params.itemId
  if (itemId !== undefined) {
    if (typeof itemId !== 'string' || !items.some((i) => i.recordId === itemId)) return fail('Unknown item.')
    await room.update('bill-items', itemId, { name, quantity, unitPriceCents: unit, lineTotalCents })
    await refreshStatus(room, billId)
    return ok({ itemId })
  }
  if (items.length >= MAX_ITEMS) return fail(`A bill can have at most ${MAX_ITEMS} items.`)
  const position = items.reduce((m, r) => Math.max(m, r.data.position ?? 0), 0) + 1
  const newId = crypto.randomUUID()
  await room.create(
    'bill-items',
    { name, quantity, unitPriceCents: unit, lineTotalCents, position, source: 'host' },
    newId,
  )
  await refreshStatus(room, billId)
  return ok({ itemId: newId })
}

/** Remove an item and everyone's claims on it. */
async function deleteItem(ctx: Ctx): Promise<ActionResult> {
  const loaded = await loadHostBill(ctx)
  if (isResult(loaded)) return loaded
  const { room, billId, bill } = loaded
  if (!EDITABLE.has(bill.status)) return fail('This bill is locked.', 'wrong_state')
  const itemId = ctx.params.itemId
  if (typeof itemId !== 'string') return fail('Unknown item.')
  const got = await room.get('bill-items', itemId)
  if (!got.success) return fail('Unknown item.')
  await room.remove('bill-items', itemId)
  for (let i = 0; i < 20; i++) {
    const r = await room.deleteWhere('bill-claims', { itemId }, 500)
    if (!r.success || (r.data as { deleted: number }).deleted < 500) break
  }
  await refreshStatus(room, billId)
  return ok({ itemId })
}

/** Tax, fees, discount, printed tip, printed total, extra tip, title. */
async function setCharges(ctx: Ctx): Promise<ActionResult> {
  const loaded = await loadHostBill(ctx)
  if (isResult(loaded)) return loaded
  const { room, billId, bill } = loaded
  if (!EDITABLE.has(bill.status)) return fail('This bill is locked.', 'wrong_state')

  const p = ctx.params
  const patch: Partial<BillMeta> = {}
  for (const k of ['taxCents', 'feesCents', 'discountCents', 'printedTipCents'] as const) {
    if (p[k] === undefined) continue
    const v = int(p[k], 0, MAX_CENTS)
    if (v === null) return fail(`${k} must be whole cents, not negative.`)
    patch[k] = v
  }
  if (p.printedTotalCents !== undefined) {
    const v = p.printedTotalCents === null ? null : int(p.printedTotalCents, 0, MAX_CENTS)
    if (v === null && p.printedTotalCents !== null) return fail('The total must be whole cents.')
    patch.printedTotalCents = v
  }
  if (p.extraTipMode !== undefined) {
    const mode = p.extraTipMode
    if (mode !== 'none' && mode !== 'percent' && mode !== 'amount') return fail('Unknown tip mode.')
    const value = mode === 'none' ? 0 : int(p.extraTipValue, 0, mode === 'percent' ? 10_000 : MAX_CENTS)
    if (value === null) return fail(mode === 'percent' ? 'Tip % must be 0–100 (in hundredths).' : 'Tip must be whole cents.')
    patch.extraTipMode = mode
    patch.extraTipValue = value
  }
  if (p.title !== undefined) {
    const t = cleanText(p.title, 80)
    if (!t) return fail('Give the bill a name.')
    patch.title = t
  }
  await room.update('bill-meta', billId, patch)
  if (patch.title) await setMyBillsStatus(ctx, billId, { title: patch.title })
  await refreshStatus(room, billId)
  return ok({ billId })
}

/** Share the bill. Blocked unless items + charges equal the printed total EXACTLY. */
async function openBill(ctx: Ctx): Promise<ActionResult> {
  const loaded = await loadHostBill(ctx)
  if (isResult(loaded)) return loaded
  const { room, billId, bill } = loaded
  if (bill.status === 'open') return ok({ status: 'open' })
  if (bill.status !== 'draft' && bill.status !== 'needs_fix') return fail('This bill is locked.', 'wrong_state')
  const items = await queryAll<Item>(room, 'bill-items')
  const v = validation(bill, items)
  if (!v.ok) return fail(`The receipt doesn't add up yet: ${v.problems.join('; ')}.`, 'invalid_bill')
  await room.update('bill-meta', billId, { status: 'open' })
  await setMyBillsStatus(ctx, billId, { status: 'open' })
  return ok({ status: 'open' })
}

/**
 * Lock the bill and freeze everyone's totals.
 *
 * Race handling (no multi-record transactions exist):
 *  1. Flip status to 'finalizing' FIRST. setClaim refuses to start once it sees that.
 *  2. Read claims, compute, read claims AGAIN. If a claim landed in between,
 *     the two reads differ, so go round again (bounded).
 *  3. Write the snapshot into bill-meta.result and set 'finalized'.
 * From then on the snapshot is the only truth: the UI shows `result`, and any
 * claim row that sneaks in afterwards is ignored.
 */
async function finalizeBill(ctx: Ctx): Promise<ActionResult> {
  const loaded = await loadHostBill(ctx)
  if (isResult(loaded)) return loaded
  const { room, billId, bill } = loaded
  if (bill.status === 'finalized') return ok({ status: 'finalized', result: bill.result })
  if (bill.status !== 'open' && bill.status !== 'finalizing') {
    return fail('Share the bill (and make it add up) before finalizing.', 'wrong_state')
  }

  const items = await queryAll<Item>(room, 'bill-items')
  const v = validation(bill, items)
  if (!v.ok) return fail(`The receipt doesn't add up: ${v.problems.join('; ')}.`, 'invalid_bill')

  await room.update('bill-meta', billId, { status: 'finalizing' })

  const claimKey = (cs: Rec<Claim>[]) => cs.map((c) => c.recordId).sort().join('|')
  let snapshot: { claims: Rec<Claim>[]; people: Rec<Person>[] } | null = null
  for (let attempt = 0; attempt < 5 && !snapshot; attempt++) {
    const claims = await queryAll<Claim>(room, 'bill-claims')
    const people = await queryAll<Person>(room, 'bill-people')
    const again = await queryAll<Claim>(room, 'bill-claims')
    if (claimKey(claims) === claimKey(again)) snapshot = { claims, people }
  }
  if (!snapshot) {
    await room.update('bill-meta', billId, { status: 'open' })
    return fail('People are still tapping. Try finalizing again in a moment.', 'busy')
  }

  const itemsSubtotal = items.reduce((a, i) => a + i.data.lineTotalCents, 0)
  const extraTip = extraTipCents(bill, itemsSubtotal)
  const alloc = allocate({
    items: items.map((i) => ({ id: i.recordId, lineTotalCents: i.data.lineTotalCents })),
    claims: snapshot.claims.map((c) => ({ itemId: c.data.itemId, userId: c.data.userId })),
    participants: snapshot.people.map((p) => ({ userId: p.data.userId, joinedAt: p.data.joinedAt ?? 0 })),
    taxCents: bill.taxCents ?? 0,
    feesCents: bill.feesCents ?? 0,
    discountCents: bill.discountCents ?? 0,
    tipCents: (bill.printedTipCents ?? 0) + extraTip,
  })
  if (alloc.unclaimedItemIds.length > 0) {
    await room.update('bill-meta', billId, { status: 'open' })
    const names = items.filter((i) => alloc.unclaimedItemIds.includes(i.recordId)).map((i) => i.data.name)
    return fail(`Still unclaimed: ${names.slice(0, 5).join(', ')}${names.length > 5 ? '…' : ''}.`, 'unclaimed')
  }

  const nameOf = new Map(snapshot.people.map((p) => [p.data.userId, p.data.displayName || 'Guest']))
  const claimersOf = new Map<string, string[]>()
  for (const c of snapshot.claims) {
    if (!claimersOf.has(c.data.itemId)) claimersOf.set(c.data.itemId, [])
    const list = claimersOf.get(c.data.itemId)!
    if (!list.includes(c.data.userId)) list.push(c.data.userId)
  }
  const result: BillResult = {
    computedAt: Date.now(),
    grandTotalCents: alloc.grandTotalCents,
    extraTipCents: extraTip,
    people: alloc.people.map((p) => ({ ...p, displayName: nameOf.get(p.userId) ?? 'Guest' })),
    items: items
      .slice()
      .sort((a, b) => (a.data.position ?? 0) - (b.data.position ?? 0))
      .map((i) => ({
        itemId: i.recordId,
        name: i.data.name,
        lineTotalCents: i.data.lineTotalCents,
        claimers: claimersOf.get(i.recordId) ?? [],
      })),
  }
  await room.update('bill-meta', billId, { status: 'finalized', result, finalizedAt: Date.now() })
  await setMyBillsStatus(ctx, billId, { status: 'finalized' })
  return ok({ status: 'finalized', result })
}

// ---------------------------------------------------------------------------
// Guest actions (any signed-in user with the link)
// ---------------------------------------------------------------------------

/** Join a bill. Display name comes from the caller's account, not the request. */
async function joinBill(ctx: Ctx): Promise<ActionResult> {
  const loaded = await loadBill(ctx)
  if (isResult(loaded)) return loaded
  const { room } = loaded
  const existing = await room.get('bill-people', ctx.userId)
  if (existing.success) return ok({ joined: true })
  if (loaded.bill.status === 'finalized' || loaded.bill.status === 'finalizing') {
    return fail('This bill is already settled.', 'wrong_state')
  }
  const people = await queryAll<Person>(room, 'bill-people')
  if (people.length >= MAX_PEOPLE) return fail(`A bill can have at most ${MAX_PEOPLE} people.`)
  const me = await ctx.tools.get<{ name?: string }>('users', ctx.userId)
  const displayName = (me.success && cleanText(me.data.record.data.name, 60)) || 'Guest'
  await room.create('bill-people', { userId: ctx.userId, displayName, joinedAt: Date.now(), isHost: false }, ctx.userId)
  return ok({ joined: true })
}

/**
 * Claim or unclaim ONE item for YOURSELF. `claimed` is a target state, not a
 * toggle, so double taps and retries are harmless.
 *
 * Concurrency: the row id is `${itemId}:${ctx.userId}`. Two people claiming
 * the same item at once write two DIFFERENT rows; nothing is overwritten.
 * Re-claiming upserts the same row; uniqueOn backs that up.
 */
async function setClaim(ctx: Ctx): Promise<ActionResult> {
  const loaded = await loadBill(ctx)
  if (isResult(loaded)) return loaded
  const { room, billId, bill } = loaded
  if (bill.status !== 'open') {
    return fail(
      bill.status === 'needs_fix' ? 'The host is fixing the bill. Try again in a moment.' : 'Claiming is closed.',
      'wrong_state',
    )
  }
  const itemId = ctx.params.itemId
  const claimed = ctx.params.claimed
  if (typeof itemId !== 'string' || typeof claimed !== 'boolean') return fail('Bad request.')
  const me = await room.get('bill-people', ctx.userId)
  if (!me.success) return fail('Join the bill first.', 'not_joined')
  const item = await room.get('bill-items', itemId)
  if (!item.success) return fail('Unknown item.')

  const claimId = `${itemId}:${ctx.userId}`
  if (claimed) {
    const r = await room.create('bill-claims', { itemId, userId: ctx.userId }, claimId)
    if (!r.success && !/duplicate/i.test(r.error)) return r
  } else {
    const r = await room.remove('bill-claims', claimId)
    if (!r.success && !/not.?found/i.test(r.error)) return r
  }

  // Check AFTER writing: if finalize started meanwhile, say so honestly.
  const after = await room.get<BillMeta>('bill-meta', billId)
  if (after.success && after.data.record.data.status !== 'open') {
    return fail('The host just locked the bill, so your last tap may not count. Check the final totals.', 'locked')
  }
  return ok({ itemId, claimed })
}

/** Opt-in "email me my share". All rules live in email-share.ts (unit-tested). */
async function emailMyShare(ctx: Ctx): Promise<ActionResult> {
  const roomId = billRoomId(ctx.params.billId)
  if (!roomId) return fail('Unknown bill.', 'not_found')
  return emailMyShareCore({
    userId: ctx.userId,
    billId: ctx.params.billId as string,
    room: createRoomTools(ctx.env, ctx.userId, ctx.callerJwt, roomId),
    main: ctx.tools,
    // Link built from the app's own name, never from the request.
    origin: `https://${ctx.env.APP_NAME}.app.space`,
  })
}

export const billActions = {
  createBill,
  extractReceipt,
  upsertItem,
  deleteItem,
  setCharges,
  openBill,
  finalizeBill,
  joinBill,
  setClaim,
  emailMyShare,
}
