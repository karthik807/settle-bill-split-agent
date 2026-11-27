/**
 * Settle money math. Pure functions: no network, no storage, no clocks.
 *
 * Rules that hold everywhere in this file:
 *  - Money is an integer number of cents. Never a float, never dollars.
 *  - The LLM's numbers are never trusted: amounts are parsed from strings,
 *    and every total is recomputed here.
 *  - Rounding has exactly one rule: LARGEST REMAINDER (Hamilton's method).
 *    See `largestRemainder` below. Every split in the app goes through it, so
 *    the pieces always add back up to the whole, to the cent.
 *
 * The same file runs in the worker (the authority: validate before sharing,
 * compute at finalize) and in the browser (the live "your total so far").
 */

/** Hard ceiling for any single amount: $10,000,000.00. Keeps BigInt-free
 *  inputs far inside Number's safe-integer range. */
export const MAX_CENTS = 1_000_000_000

// ---------------------------------------------------------------------------
// Parsing and formatting
// ---------------------------------------------------------------------------

/**
 * Parse a money string into integer cents WITHOUT going through a float.
 * Accepts "12", "12.3", "12.30", "$1,234.56", "-4.00", " 7.5 ".
 * Rejects anything with more than 2 decimals ("1.005") or stray characters:
 * an ambiguous amount must be fixed by a human, not guessed.
 * Returns null when the string is not a clean amount.
 */
export function parseCents(input: string): number | null {
  const s = input.trim().replace(/^\$/, '').replace(/,/g, '').replace(/^(-?)\$/, '$1')
  const m = /^(-?)(\d+)(?:\.(\d{1,2}))?$/.exec(s)
  if (!m) return null
  const [, sign, whole, frac = ''] = m
  const cents = Number(whole) * 100 + Number(frac.padEnd(2, '0'))
  if (!Number.isSafeInteger(cents) || cents > MAX_CENTS) return null
  return sign === '-' ? -cents : cents
}

/** 1234 → "12.34", -5 → "-0.05". Display only. */
export function formatCents(cents: number): string {
  const sign = cents < 0 ? '-' : ''
  const abs = Math.abs(cents)
  return `${sign}${Math.floor(abs / 100)}.${String(abs % 100).padStart(2, '0')}`
}

/**
 * Tip from a percentage, in integer cents.
 * `basisPoints` is the percent × 100 (18% = 1800, 12.5% = 1250) so the
 * percentage itself is never a float. Rounds half up: 18% of $10.03 is
 * 180.54 cents → 181. Base is the PRE-TAX item subtotal (US convention).
 */
export function tipFromPercent(baseCents: number, basisPoints: number): number {
  assertCents(baseCents, 'baseCents')
  if (!Number.isSafeInteger(basisPoints) || basisPoints < 0 || basisPoints > 10_000) {
    throw new RangeError('basisPoints must be an integer from 0 to 10000 (0%–100%)')
  }
  return Number((BigInt(baseCents) * BigInt(basisPoints) + 5_000n) / 10_000n)
}

// ---------------------------------------------------------------------------
// The one rounding rule
// ---------------------------------------------------------------------------

/**
 * Split `total` cents in proportion to `weights`, returning whole cents that
 * sum to exactly `total`.
 *
 * Largest remainder, step by step:
 *   1. Each slot's exact share is total × weight / Σweights (a fraction).
 *   2. Everyone gets the rounded-DOWN share.
 *   3. That leaves k < (number of slots) cents undistributed. They go one each
 *      to the k slots whose dropped fractions were largest.
 *   4. Ties (equal fractions) go to the EARLIER slot. Callers put slots in a
 *      documented order, so the result is deterministic.
 *
 * Guarantees: Σresult === total, and each slot is within 1 cent of its exact
 * share (strictly less than 1 cent away).
 *
 * All weights zero → equal split (every slot weight 1).
 * Negative total → split |total| and negate (used for discounts).
 * Math is BigInt so fractions are exact, never floating point.
 */
export function largestRemainder(total: number, weights: readonly bigint[]): number[] {
  if (!Number.isSafeInteger(total)) throw new RangeError('total must be an integer')
  if (weights.length === 0) {
    if (total === 0) return []
    throw new RangeError('cannot split a non-zero amount across zero slots')
  }
  if (total < 0) return largestRemainder(-total, weights).map((c) => (c === 0 ? 0 : -c))
  if (weights.some((w) => w < 0n)) throw new RangeError('weights must be >= 0')

  let w = weights
  let sum = w.reduce((a, b) => a + b, 0n)
  if (sum === 0n) {
    w = weights.map(() => 1n)
    sum = BigInt(weights.length)
  }

  const T = BigInt(total)
  const floors = w.map((wi) => (T * wi) / sum)
  const rems = w.map((wi) => (T * wi) % sum)
  let leftover = Number(T - floors.reduce((a, b) => a + b, 0n))

  // Indices sorted by remainder (largest first), ties by original position.
  const order = rems
    .map((r, i) => ({ r, i }))
    .sort((a, b) => (a.r === b.r ? a.i - b.i : a.r > b.r ? -1 : 1))

  const out = floors.map(Number)
  for (const { i } of order) {
    if (leftover === 0) break
    out[i] += 1
    leftover -= 1
  }
  return out
}

// ---------------------------------------------------------------------------
// Validation (blocks sharing until the receipt adds up)
// ---------------------------------------------------------------------------

export interface BillCharges {
  /** Sales tax printed on the receipt. */
  taxCents: number
  /** Service charges / fees printed on the receipt (>= 0). */
  feesCents: number
  /** Discounts / coupons printed on the receipt, as a POSITIVE number. */
  discountCents: number
  /** Tip printed on the receipt, if any (0 when absent). */
  printedTipCents: number
}

export interface ValidationInput extends BillCharges {
  items: readonly { lineTotalCents: number }[]
  printedTotalCents: number
}

export interface ValidationResult {
  ok: boolean
  /** items + tax + fees − discounts + printed tip. */
  computedTotalCents: number
  /** computed − printed. Positive means the items add up to MORE than the receipt. */
  diffCents: number
  problems: string[]
}

/**
 * The receipt check: items + tax + fees − discounts + printed tip must equal
 * the printed total EXACTLY. Anything else blocks sharing.
 */
export function validateBill(input: ValidationInput): ValidationResult {
  const problems: string[] = []
  const check = (v: number, name: string) => {
    if (!Number.isSafeInteger(v)) problems.push(`${name} is not a whole number of cents`)
    else if (v < 0) problems.push(`${name} cannot be negative`)
    else if (v > MAX_CENTS) problems.push(`${name} is too large`)
  }
  if (input.items.length === 0) problems.push('the bill has no items')
  input.items.forEach((it, i) => check(it.lineTotalCents, `item ${i + 1}`))
  check(input.taxCents, 'tax')
  check(input.feesCents, 'fees')
  check(input.discountCents, 'discount')
  check(input.printedTipCents, 'printed tip')
  check(input.printedTotalCents, 'total')

  if (problems.length > 0) {
    return { ok: false, computedTotalCents: NaN, diffCents: NaN, problems }
  }

  const itemsCents = input.items.reduce((a, it) => a + it.lineTotalCents, 0)
  const computed =
    itemsCents + input.taxCents + input.feesCents - input.discountCents + input.printedTipCents
  const diff = computed - input.printedTotalCents
  if (input.discountCents > itemsCents) problems.push('discount is larger than the items subtotal')
  if (diff !== 0) problems.push(`items and charges add up to ${formatCents(computed)}, receipt says ${formatCents(input.printedTotalCents)}`)
  return { ok: problems.length === 0, computedTotalCents: computed, diffCents: diff, problems }
}

/**
 * Line sanity check: when the receipt shows a whole-number quantity and a unit
 * price, quantity × unit must equal the line total. Returns true on mismatch.
 * Fractional quantities (1.5 lb) are not checked.
 */
export function lineMismatch(quantity: number, unitPriceCents: number, lineTotalCents: number): boolean {
  if (!Number.isSafeInteger(quantity) || quantity <= 0) return false
  return quantity * unitPriceCents !== lineTotalCents
}

// ---------------------------------------------------------------------------
// Allocation (who owes what)
// ---------------------------------------------------------------------------

/** The pseudo-person that holds unclaimed items in a live preview. */
export const UNCLAIMED = '__unclaimed__'

export interface AllocationInput extends Omit<BillCharges, 'printedTipCents'> {
  items: readonly { id: string; lineTotalCents: number }[]
  claims: readonly { itemId: string; userId: string }[]
  /** Join order is the tie-break order. */
  participants: readonly { userId: string; joinedAt: number }[]
  /** ALL tip: printed tip + the host's extra tip. */
  tipCents: number
}

export interface PersonShare {
  userId: string
  itemsCents: number
  taxCents: number
  feesCents: number
  /** Negative or zero: this person's share of the discount. */
  discountCents: number
  tipCents: number
  totalCents: number
}

export interface AllocationResult {
  /** Real people, in tie-break order. Only people with at least one claim. */
  people: PersonShare[]
  /** The share of unclaimed items. All zero once every item is claimed. */
  unclaimed: PersonShare
  unclaimedItemIds: string[]
  /** items + tax + fees − discount + tip. Σpeople + unclaimed === this, always. */
  grandTotalCents: number
}

/**
 * Who owes what, in three steps (each step is one `largestRemainder` call per
 * column, so every column adds up exactly):
 *
 *  1. ITEMS. A shared item is split equally among its claimers. Each person's
 *     exact item share is Σ(line ÷ claimers), a fraction. We put everyone
 *     on a common denominator (BigInt, exact) and round ONCE over the whole
 *     subtotal. This avoids rounding per item, which would hand the same person
 *     the spare penny on every item.
 *  2. TAX, FEES, DISCOUNT, TIP. Each is split in proportion to the item
 *     subtotals from step 1, separately, so each column adds up exactly.
 *  3. TOTAL per person = sum of their columns.
 *
 * Unclaimed items go to an UNCLAIMED pseudo-person (always last in tie order)
 * so the live preview still adds up. Finalize refuses while that bucket is
 * non-empty.
 *
 * Tie-break order: participants by `joinedAt`, then `userId`. Claimers missing
 * from `participants` come after them, sorted by `userId`. Duplicate claims and
 * claims on unknown items are ignored.
 */
export function allocate(input: AllocationInput): AllocationResult {
  for (const it of input.items) assertCents(it.lineTotalCents, `item ${it.id}`)
  assertCents(input.taxCents, 'tax')
  assertCents(input.feesCents, 'fees')
  assertCents(input.discountCents, 'discount')
  assertCents(input.tipCents, 'tip')

  const itemIds = new Set(input.items.map((i) => i.id))
  if (itemIds.size !== input.items.length) throw new RangeError('duplicate item id')

  // itemId → set of claimers (deduped, unknown items dropped)
  const claimersByItem = new Map<string, Set<string>>()
  for (const c of input.claims) {
    if (!itemIds.has(c.itemId) || c.userId === UNCLAIMED) continue
    let set = claimersByItem.get(c.itemId)
    if (!set) claimersByItem.set(c.itemId, (set = new Set()))
    set.add(c.userId)
  }

  // Tie-break order for real people who claimed something.
  const claimers = new Set<string>()
  for (const set of claimersByItem.values()) for (const u of set) claimers.add(u)
  const joined = [...input.participants]
    .sort((a, b) => a.joinedAt - b.joinedAt || cmp(a.userId, b.userId))
    .map((p) => p.userId)
  const seen = new Set<string>()
  const order: string[] = []
  for (const u of joined) if (claimers.has(u) && !seen.has(u)) { seen.add(u); order.push(u) }
  for (const u of [...claimers].sort(cmp)) if (!seen.has(u)) { seen.add(u); order.push(u) }
  const slots = [...order, UNCLAIMED]
  const slotIndex = new Map(slots.map((u, i) => [u, i]))

  // Step 1: exact item shares on a common denominator L = lcm(claimer counts).
  let L = 1n
  for (const set of claimersByItem.values()) L = lcm(L, BigInt(set.size))
  const numerators = slots.map(() => 0n)
  const unclaimedItemIds: string[] = []
  for (const it of input.items) {
    const set = claimersByItem.get(it.id)
    const cents = BigInt(it.lineTotalCents)
    if (!set || set.size === 0) {
      unclaimedItemIds.push(it.id)
      numerators[slotIndex.get(UNCLAIMED)!] += cents * L
      continue
    }
    const each = (cents * L) / BigInt(set.size) // exact: L is a multiple of set.size
    for (const u of set) numerators[slotIndex.get(u)!] += each
  }
  const subtotal = input.items.reduce((a, it) => a + it.lineTotalCents, 0)
  const itemsCol = largestRemainder(subtotal, numerators)

  // Step 2: charges in proportion to the rounded item subtotals.
  // Edge case: if every subtotal is 0 (all items free), split charges EQUALLY,
  // but only among real claimers, plus the unclaimed bucket only if it
  // actually holds items. Otherwise an empty bucket would soak up tax.
  let basis = itemsCol.map(BigInt)
  if (basis.every((b) => b === 0n)) {
    const bucketCounts = unclaimedItemIds.length > 0 || order.length === 0
    basis = slots.map((u) => (u === UNCLAIMED ? (bucketCounts ? 1n : 0n) : 1n))
  }
  const taxCol = largestRemainder(input.taxCents, basis)
  const feesCol = largestRemainder(input.feesCents, basis)
  const discCol = largestRemainder(-input.discountCents, basis)
  const tipCol = largestRemainder(input.tipCents, basis)

  const shares: PersonShare[] = slots.map((userId, i) => ({
    userId,
    itemsCents: itemsCol[i],
    taxCents: taxCol[i],
    feesCents: feesCol[i],
    discountCents: discCol[i],
    tipCents: tipCol[i],
    totalCents: itemsCol[i] + taxCol[i] + feesCol[i] + discCol[i] + tipCol[i],
  }))

  return {
    people: shares.slice(0, -1),
    unclaimed: shares[shares.length - 1],
    unclaimedItemIds,
    grandTotalCents: subtotal + input.taxCents + input.feesCents - input.discountCents + input.tipCents,
  }
}

// ---------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------

function assertCents(v: number, name: string): void {
  if (!Number.isSafeInteger(v) || v < 0 || v > MAX_CENTS) {
    throw new RangeError(`${name} must be a whole number of cents from 0 to ${MAX_CENTS}`)
  }
}

function cmp(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0
}

function gcd(a: bigint, b: bigint): bigint {
  while (b !== 0n) [a, b] = [b, a % b]
  return a
}

function lcm(a: bigint, b: bigint): bigint {
  return (a / gcd(a, b)) * b
}
