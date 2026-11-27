import { describe, expect, it } from 'vitest'
import {
  UNCLAIMED,
  allocate,
  formatCents,
  largestRemainder,
  lineMismatch,
  parseCents,
  tipFromPercent,
  validateBill,
  type AllocationInput,
} from './money'

const ppl = (...ids: string[]) => ids.map((userId, i) => ({ userId, joinedAt: i }))
const noCharges = { taxCents: 0, feesCents: 0, discountCents: 0, tipCents: 0 }
const byUser = (r: ReturnType<typeof allocate>) =>
  Object.fromEntries(r.people.map((p) => [p.userId, p]))

// ---------------------------------------------------------------------------
describe('parseCents', () => {
  it.each([
    ['12', 1200],
    ['12.3', 1230],
    ['12.30', 1230],
    ['0.01', 1],
    ['$1,234.56', 123456],
    [' 7.5 ', 750],
    ['-4.00', -400],
    ['-$4.00', -400],
    ['0', 0],
  ])('%s → %d', (s, cents) => expect(parseCents(s)).toBe(cents))

  it.each(['', 'abc', '1.005', '1.2.3', '12.', '.5', '1e3', '12 34', 'NaN', '99999999999'])(
    'rejects %j',
    (s) => expect(parseCents(s)).toBeNull(),
  )

  it('never goes through a float (0.29 is famously 28.999… as a float × 100)', () => {
    expect(parseCents('0.29')).toBe(29)
    expect(parseCents('1.15')).toBe(115)
  })
})

describe('formatCents', () => {
  it.each([
    [0, '0.00'],
    [5, '0.05'],
    [1234, '12.34'],
    [-5, '-0.05'],
    [100000, '1000.00'],
  ])('%d → %s', (c, s) => expect(formatCents(c)).toBe(s))
})

describe('tipFromPercent (basis points, half-up)', () => {
  it('18% of $10.03 = 180.54¢ → 181¢', () => expect(tipFromPercent(1003, 1800)).toBe(181))
  it('15% of $10.00 = 150¢ exactly', () => expect(tipFromPercent(1000, 1500)).toBe(150))
  it('12.5% of $9.99 = 124.875¢ → 125¢', () => expect(tipFromPercent(999, 1250)).toBe(125))
  it('exact half rounds up: 10% of $0.05 = 0.5¢ → 1¢', () => expect(tipFromPercent(5, 1000)).toBe(1))
  it('0% → 0', () => expect(tipFromPercent(5000, 0)).toBe(0))
  it('rejects fractional or out-of-range percentages', () => {
    expect(() => tipFromPercent(1000, 18.5)).toThrow()
    expect(() => tipFromPercent(1000, -1)).toThrow()
    expect(() => tipFromPercent(1000, 10_001)).toThrow()
  })
})

describe('lineMismatch', () => {
  it('2 × $6.00 = $12.00 is fine', () => expect(lineMismatch(2, 600, 1200)).toBe(false))
  it('2 × $6.00 ≠ $11.00 is flagged', () => expect(lineMismatch(2, 600, 1100)).toBe(true))
  it('fractional quantity (1.5 lb) is not checked', () => expect(lineMismatch(1.5, 333, 500)).toBe(false))
})

// ---------------------------------------------------------------------------
describe('largestRemainder', () => {
  it('$10.00 three ways → 334 / 333 / 333 (spare cent to the first in order)', () => {
    expect(largestRemainder(1000, [1n, 1n, 1n])).toEqual([334, 333, 333])
  })
  it('1¢ three ways → 1 / 0 / 0', () => expect(largestRemainder(1, [1n, 1n, 1n])).toEqual([1, 0, 0]))
  it('2¢ three ways → 1 / 1 / 0', () => expect(largestRemainder(2, [1n, 1n, 1n])).toEqual([1, 1, 0]))

  it('proportional: $1.00 tax over 1000/2000/3000 → 17 / 33 / 50', () => {
    // exact: 16.67, 33.33, 50.00 → floors 16+33+50 = 99; the spare cent goes to
    // the largest dropped fraction (.67, the first slot)
    expect(largestRemainder(100, [1000n, 2000n, 3000n])).toEqual([17, 33, 50])
  })

  it('the LARGEST remainder wins, not the first slot', () => {
    // exact: 0.2, 0.8 → second slot gets the cent
    expect(largestRemainder(1, [1n, 4n])).toEqual([0, 1])
  })

  it('tie on remainder → earlier slot', () => expect(largestRemainder(5, [1n, 1n])).toEqual([3, 2]))
  it('negative totals (discounts) split by magnitude', () =>
    expect(largestRemainder(-100, [1000n, 500n])).toEqual([-67, -33]))
  it('all-zero weights → equal split', () => expect(largestRemainder(3, [0n, 0n])).toEqual([2, 1]))
  it('zero weight gets nothing when others have weight', () =>
    expect(largestRemainder(99, [0n, 1n, 2n])).toEqual([0, 33, 66]))
  it('0 over no slots is fine; non-zero over no slots throws', () => {
    expect(largestRemainder(0, [])).toEqual([])
    expect(() => largestRemainder(1, [])).toThrow()
  })
  it('rejects non-integer totals and negative weights', () => {
    expect(() => largestRemainder(1.5, [1n])).toThrow()
    expect(() => largestRemainder(10, [1n, -1n])).toThrow()
  })
})

// ---------------------------------------------------------------------------
describe('validateBill', () => {
  const base = {
    items: [{ lineTotalCents: 1250 }, { lineTotalCents: 899 }],
    taxCents: 190,
    feesCents: 0,
    discountCents: 0,
    printedTipCents: 0,
    printedTotalCents: 2339,
  }

  it('passes when items + tax = total exactly', () => {
    expect(validateBill(base)).toMatchObject({ ok: true, diffCents: 0, computedTotalCents: 2339 })
  })

  it('fails when off by 7¢ and reports the direction', () => {
    const r = validateBill({ ...base, printedTotalCents: 2332 })
    expect(r.ok).toBe(false)
    expect(r.diffCents).toBe(7) // items add up to MORE than the receipt
    expect(r.problems.join()).toMatch(/23\.39.*23\.32/)
  })

  it('includes fees, subtracts discounts, includes a printed tip', () => {
    expect(
      validateBill({ ...base, feesCents: 300, discountCents: 500, printedTipCents: 400, printedTotalCents: 2539 }).ok,
    ).toBe(true)
  })

  it('rejects no items, negatives, fractions, and a discount above the subtotal', () => {
    expect(validateBill({ ...base, items: [] }).ok).toBe(false)
    expect(validateBill({ ...base, taxCents: -1 }).ok).toBe(false)
    expect(validateBill({ ...base, items: [{ lineTotalCents: 12.5 }] }).ok).toBe(false)
    expect(validateBill({ ...base, discountCents: 3000, printedTotalCents: 2339 - 3000 }).ok).toBe(false)
  })
})

// ---------------------------------------------------------------------------
describe('allocate: worked examples', () => {
  it('$10.00 pizza shared 3 ways → 3.34 / 3.33 / 3.33', () => {
    const r = allocate({
      ...noCharges,
      items: [{ id: 'pizza', lineTotalCents: 1000 }],
      claims: [
        { itemId: 'pizza', userId: 'ana' },
        { itemId: 'pizza', userId: 'ben' },
        { itemId: 'pizza', userId: 'cara' },
      ],
      participants: ppl('ana', 'ben', 'cara'),
    })
    expect(r.people.map((p) => p.totalCents)).toEqual([334, 333, 333])
    expect(r.unclaimedItemIds).toEqual([])
  })

  it('no "same person gets every spare penny": three $1.00 items shared 3 ways → exactly $1.00 each', () => {
    // Rounding per item would give ana 34+34+34 = 102¢. Rounding once over the
    // exact fractional totals gives everyone exactly 100¢.
    const items = ['a', 'b', 'c'].map((id) => ({ id, lineTotalCents: 100 }))
    const claims = items.flatMap((it) => ['ana', 'ben', 'cara'].map((u) => ({ itemId: it.id, userId: u })))
    const r = allocate({ ...noCharges, items, claims, participants: ppl('ana', 'ben', 'cara') })
    expect(r.people.map((p) => p.itemsCents)).toEqual([100, 100, 100])
  })

  it('realistic bill: solo items + shared nachos + tax + tip', () => {
    // burger 12.50 (ana), salad 8.99 (ben), nachos 10.01 shared by all three.
    // Exact item shares: ana 1583.67, ben 1232.67, cara 333.67 (all .67, a tie)
    //   floors 1583 + 1232 + 333 = 3148 → 2 spare cents → ana, ben (join order)
    // Tax 287 on basis 1584/1233/333 (sum 3150):
    //   exact 144.32 / 112.34 / 30.34 → floors 286 → 1 spare → tie .34 → ben
    const input: AllocationInput = {
      items: [
        { id: 'burger', lineTotalCents: 1250 },
        { id: 'salad', lineTotalCents: 899 },
        { id: 'nachos', lineTotalCents: 1001 },
      ],
      claims: [
        { itemId: 'burger', userId: 'ana' },
        { itemId: 'salad', userId: 'ben' },
        { itemId: 'nachos', userId: 'ana' },
        { itemId: 'nachos', userId: 'ben' },
        { itemId: 'nachos', userId: 'cara' },
      ],
      participants: ppl('ana', 'ben', 'cara'),
      taxCents: 287,
      feesCents: 0,
      discountCents: 0,
      tipCents: 567, // 18% of 3150 = 567 exactly
    }
    const r = allocate(input)
    const u = byUser(r)
    expect([u.ana.itemsCents, u.ben.itemsCents, u.cara.itemsCents]).toEqual([1584, 1233, 333])
    expect([u.ana.taxCents, u.ben.taxCents, u.cara.taxCents]).toEqual([144, 113, 30])
    expect(r.people.reduce((a, p) => a + p.tipCents, 0)).toBe(567)
    expect(r.people.reduce((a, p) => a + p.totalCents, 0)).toBe(3150 + 287 + 567)
    expect(r.grandTotalCents).toBe(4004)
  })

  it('1¢ item three ways, with 1¢ tax → the same person gets both cents, nobody else pays', () => {
    const r = allocate({
      ...noCharges,
      taxCents: 1,
      items: [{ id: 'mint', lineTotalCents: 1 }],
      claims: ['ana', 'ben', 'cara'].map((u) => ({ itemId: 'mint', userId: u })),
      participants: ppl('ana', 'ben', 'cara'),
    })
    expect(r.people.map((p) => p.totalCents)).toEqual([2, 0, 0])
  })

  it('odd-cent tax between two equal subtotals → tie goes to the earlier joiner', () => {
    const r = allocate({
      ...noCharges,
      taxCents: 1,
      items: [
        { id: 'x', lineTotalCents: 100 },
        { id: 'y', lineTotalCents: 100 },
      ],
      claims: [
        { itemId: 'x', userId: 'ben' },
        { itemId: 'y', userId: 'ana' },
      ],
      participants: [
        { userId: 'ben', joinedAt: 5 },
        { userId: 'ana', joinedAt: 9 },
      ],
    })
    expect(byUser(r).ben.taxCents).toBe(1)
    expect(byUser(r).ana.taxCents).toBe(0)
  })

  it('discounts and fees are allocated proportionally like tax', () => {
    const r = allocate({
      items: [
        { id: 'a', lineTotalCents: 1000 },
        { id: 'b', lineTotalCents: 500 },
      ],
      claims: [
        { itemId: 'a', userId: 'ana' },
        { itemId: 'b', userId: 'ben' },
      ],
      participants: ppl('ana', 'ben'),
      taxCents: 0,
      feesCents: 150,
      discountCents: 100,
      tipCents: 0,
    })
    const u = byUser(r)
    expect([u.ana.discountCents, u.ben.discountCents]).toEqual([-67, -33])
    expect([u.ana.feesCents, u.ben.feesCents]).toEqual([100, 50])
    expect(u.ana.totalCents + u.ben.totalCents).toBe(1500 + 150 - 100)
  })

  it('one person claims everything → they pay the whole bill', () => {
    const r = allocate({
      items: [
        { id: 'a', lineTotalCents: 777 },
        { id: 'b', lineTotalCents: 333 },
      ],
      claims: [
        { itemId: 'a', userId: 'ana' },
        { itemId: 'b', userId: 'ana' },
      ],
      participants: ppl('ana', 'ben'),
      taxCents: 99,
      feesCents: 0,
      discountCents: 0,
      tipCents: 201,
    })
    expect(r.people).toHaveLength(1) // ben claimed nothing, so he isn't listed
    expect(r.people[0].totalCents).toBe(777 + 333 + 99 + 201)
  })

  it('unclaimed items go to the UNCLAIMED bucket so the preview still adds up', () => {
    const r = allocate({
      ...noCharges,
      taxCents: 100,
      items: [
        { id: 'mine', lineTotalCents: 500 },
        { id: 'nobody', lineTotalCents: 500 },
      ],
      claims: [{ itemId: 'mine', userId: 'ana' }],
      participants: ppl('ana'),
    })
    expect(r.unclaimedItemIds).toEqual(['nobody'])
    expect(r.unclaimed.userId).toBe(UNCLAIMED)
    expect(r.unclaimed.totalCents).toBe(550)
    expect(r.people[0].totalCents).toBe(550)
  })

  it('all items free but tax > 0 → tax split equally among claimers only', () => {
    const r = allocate({
      ...noCharges,
      taxCents: 3,
      items: [{ id: 'free', lineTotalCents: 0 }],
      claims: [
        { itemId: 'free', userId: 'ana' },
        { itemId: 'free', userId: 'ben' },
      ],
      participants: ppl('ana', 'ben'),
    })
    expect(r.people.map((p) => p.taxCents)).toEqual([2, 1])
    expect(r.unclaimed.totalCents).toBe(0)
  })

  it('zero tax, zero tip, zero everything', () => {
    const r = allocate({
      ...noCharges,
      items: [{ id: 'a', lineTotalCents: 0 }],
      claims: [{ itemId: 'a', userId: 'ana' }],
      participants: ppl('ana'),
    })
    expect(r.people[0].totalCents).toBe(0)
    expect(r.grandTotalCents).toBe(0)
  })

  it('ignores duplicate claims, claims on unknown items, and orders unknown claimers last', () => {
    const r = allocate({
      ...noCharges,
      items: [{ id: 'a', lineTotalCents: 100 }],
      claims: [
        { itemId: 'a', userId: 'zed' }, // not in participants → after them
        { itemId: 'a', userId: 'ana' },
        { itemId: 'a', userId: 'ana' }, // duplicate
        { itemId: 'ghost', userId: 'ana' }, // unknown item
      ],
      participants: ppl('ana'),
    })
    expect(r.people.map((p) => [p.userId, p.itemsCents])).toEqual([
      ['ana', 50],
      ['zed', 50],
    ])
  })

  it('a large bill stays exact (20 people, $9,999.99 item shared by all)', () => {
    const users = Array.from({ length: 20 }, (_, i) => `u${String(i).padStart(2, '0')}`)
    const r = allocate({
      items: [{ id: 'feast', lineTotalCents: 999_999 }],
      claims: users.map((u) => ({ itemId: 'feast', userId: u })),
      participants: ppl(...users),
      taxCents: 88_889,
      feesCents: 0,
      discountCents: 0,
      tipCents: 180_000,
    })
    expect(r.people.reduce((a, p) => a + p.totalCents, 0)).toBe(999_999 + 88_889 + 180_000)
    const items = r.people.map((p) => p.itemsCents)
    expect(Math.max(...items) - Math.min(...items)).toBeLessThanOrEqual(1)
  })

  it('rejects bad input', () => {
    const ok = { ...noCharges, items: [{ id: 'a', lineTotalCents: 1 }], claims: [], participants: [] }
    expect(() => allocate({ ...ok, taxCents: -1 })).toThrow()
    expect(() => allocate({ ...ok, items: [{ id: 'a', lineTotalCents: 1.5 }] })).toThrow()
    expect(() =>
      allocate({ ...ok, items: [{ id: 'a', lineTotalCents: 1 }, { id: 'a', lineTotalCents: 2 }] }),
    ).toThrow()
  })
})

// ---------------------------------------------------------------------------
// Property test: random bills, checked against an INDEPENDENT exact computation.
// ---------------------------------------------------------------------------

/** Tiny seeded PRNG (mulberry32), so a failure is reproducible from its seed. */
function rng(seed: number) {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

/** Exact fraction n/d with BigInt. */
type Frac = { n: bigint; d: bigint }
const add = (a: Frac, b: Frac): Frac => ({ n: a.n * b.d + b.n * a.d, d: a.d * b.d })
/** |got − exact| < 1 cent, checked exactly: |got·d − n| < d */
const within1 = (got: number, f: Frac) => {
  const diff = BigInt(got) * f.d - f.n
  return (diff < 0n ? -diff : diff) < f.d
}

function randomBill(rand: () => number) {
  const int = (lo: number, hi: number) => lo + Math.floor(rand() * (hi - lo + 1))
  const nPeople = int(1, 8)
  const users = Array.from({ length: nPeople }, (_, i) => `p${i}`)
  const items = Array.from({ length: int(1, 15) }, (_, i) => ({
    id: `i${i}`,
    // mix of tiny, odd, and large amounts
    lineTotalCents: rand() < 0.15 ? int(0, 3) : int(1, 50_000),
  }))
  const claims = items.flatMap((it) => {
    if (rand() < 0.1) return [] // sometimes unclaimed
    const who = users.filter(() => rand() < 0.5)
    if (who.length === 0) who.push(users[int(0, nPeople - 1)])
    return who.map((u) => ({ itemId: it.id, userId: u }))
  })
  const subtotal = items.reduce((a, i) => a + i.lineTotalCents, 0)
  return {
    items,
    claims,
    participants: users.map((u, i) => ({ userId: u, joinedAt: int(0, 3) * 1000 + i })),
    taxCents: int(0, Math.max(1, Math.floor(subtotal * 0.15))),
    feesCents: rand() < 0.3 ? int(0, 2_000) : 0,
    discountCents: rand() < 0.3 ? int(0, subtotal) : 0,
    tipCents: rand() < 0.7 ? int(0, Math.floor(subtotal * 0.3)) : 0,
  } satisfies AllocationInput
}

describe('allocate: property test (5,000 random bills)', () => {
  const RUNS = 5_000

  it('every column sums exactly, everyone is within 1¢ of their exact share, and the result is deterministic', () => {
    for (let seed = 1; seed <= RUNS; seed++) {
      const bill = randomBill(rng(seed))
      const r = allocate(bill)
      const all = [...r.people, r.unclaimed]
      const ctx = `seed ${seed}`

      // 1. Each column adds up exactly to its bill-level amount.
      const sum = (k: keyof (typeof all)[number]) => all.reduce((a, p) => a + (p[k] as number), 0)
      const subtotal = bill.items.reduce((a, i) => a + i.lineTotalCents, 0)
      expect(sum('itemsCents'), ctx).toBe(subtotal)
      expect(sum('taxCents'), ctx).toBe(bill.taxCents)
      expect(sum('feesCents'), ctx).toBe(bill.feesCents)
      expect(sum('discountCents'), ctx).toBe(0 - bill.discountCents) // `0 -` avoids -0
      expect(sum('tipCents'), ctx).toBe(bill.tipCents)
      expect(sum('totalCents'), ctx).toBe(r.grandTotalCents)
      expect(r.grandTotalCents, ctx).toBe(
        subtotal + bill.taxCents + bill.feesCents - bill.discountCents + bill.tipCents,
      )
      for (const p of all) {
        expect(p.totalCents, ctx).toBe(p.itemsCents + p.taxCents + p.feesCents + p.discountCents + p.tipCents)
      }

      // 2. Item shares: within 1¢ of the exact Σ(line ÷ claimers), computed
      //    independently here with plain fractions.
      const claimers = new Map<string, Set<string>>()
      for (const c of bill.claims) {
        if (!claimers.has(c.itemId)) claimers.set(c.itemId, new Set())
        claimers.get(c.itemId)!.add(c.userId)
      }
      const exact = new Map<string, Frac>()
      for (const it of bill.items) {
        const set = claimers.get(it.id)
        const owners = set && set.size > 0 ? [...set] : [UNCLAIMED]
        const share: Frac = { n: BigInt(it.lineTotalCents), d: BigInt(owners.length) }
        for (const u of owners) exact.set(u, add(exact.get(u) ?? { n: 0n, d: 1n }, share))
      }
      for (const p of all) {
        const f = exact.get(p.userId) ?? { n: 0n, d: 1n }
        expect(within1(p.itemsCents, f), `${ctx} items ${p.userId}`).toBe(true)
      }

      // 3. Charges: within 1¢ of exact proportional share on the item basis.
      const basisSum = BigInt(subtotal)
      if (basisSum > 0n) {
        for (const p of all) {
          for (const [k, amt] of [
            ['taxCents', bill.taxCents],
            ['feesCents', bill.feesCents],
            ['tipCents', bill.tipCents],
            ['discountCents', -bill.discountCents],
          ] as const) {
            const f: Frac = { n: BigInt(amt) * BigInt(p.itemsCents), d: basisSum }
            expect(within1(p[k], f), `${ctx} ${k} ${p.userId}`).toBe(true)
          }
        }
      }

      // 4. No one with no items pays charges (when anyone has items).
      if (subtotal > 0) {
        for (const p of all) if (p.itemsCents === 0) expect(p.totalCents, ctx).toBe(0)
      }

      // 5. Deterministic: claim order doesn't change the answer.
      const shuffled = { ...bill, claims: [...bill.claims].reverse() }
      expect(allocate(shuffled), ctx).toEqual(r)
    }
  })
})
