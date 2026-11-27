import { describe, expect, it } from 'vitest'
import { validateBill } from './money'
import { parseExtraction, responseText } from './receipt'

// The exact text haiku returned in spike (a) (see NOTES.md).
const SPIKE_TEXT =
  '{"merchant":"THE COPPER KETTLE","currency":"USD","items":[{"name":"Margherita Pizza","quantity":2,"unitPrice":"14.50","lineTotal":"29.00"},{"name":"Caesar Salad","quantity":1,"unitPrice":null,"lineTotal":"11.25"},{"name":"Garlic Knots","quantity":1,"unitPrice":null,"lineTotal":"6.99"},{"name":"Draft IPA","quantity":3,"unitPrice":"7.00","lineTotal":"21.00"},{"name":"Tiramisu","quantity":1,"unitPrice":null,"lineTotal":"8.50"}],"subtotal":"76.74","tax":"6.37","fees":"2.30","discount":"5.00","tip":"0.00","total":"80.41","warnings":["Tip and signature Total lines are blank; total taken from the printed TOTAL line above them."]}'

describe('responseText', () => {
  it('skips a leading thinking block (the shape seen in the spike)', () => {
    const body = { content: [{ type: 'thinking', thinking: '' }, { type: 'text', text: SPIKE_TEXT }] }
    expect(responseText(body)).toBe(SPIKE_TEXT)
  })
  it('returns null when there is no text block', () => {
    expect(responseText({ content: [{ type: 'thinking', thinking: 'x' }] })).toBeNull()
    expect(responseText(null)).toBeNull()
    expect(responseText({})).toBeNull()
  })
})

describe('parseExtraction', () => {
  it('parses the spike response into cents, and the bill validates', () => {
    const r = parseExtraction(SPIKE_TEXT)
    expect(r.ok).toBe(true)
    if (!r.ok) return
    const v = r.value
    expect(v.merchant).toBe('THE COPPER KETTLE')
    expect(v.currency).toBe('USD')
    expect(v.items.map((i) => [i.name, i.quantity, i.unitPriceCents, i.lineTotalCents])).toEqual([
      ['Margherita Pizza', 2, 1450, 2900],
      ['Caesar Salad', 1, null, 1125],
      ['Garlic Knots', 1, null, 699],
      ['Draft IPA', 3, 700, 2100],
      ['Tiramisu', 1, null, 850],
    ])
    expect([v.taxCents, v.feesCents, v.discountCents, v.printedTipCents, v.printedTotalCents]).toEqual([
      637, 230, 500, 0, 8041,
    ])
    expect(validateBill({ ...v, printedTotalCents: v.printedTotalCents! })).toMatchObject({ ok: true, diffCents: 0 })
  })

  it('tolerates code fences and leading prose', () => {
    const r = parseExtraction('Here you go:\n```json\n' + SPIKE_TEXT + '\n```')
    expect(r.ok).toBe(true)
  })

  it('accepts numeric amounts but never more than 2 decimals', () => {
    const r = parseExtraction(
      JSON.stringify({ items: [{ name: 'A', quantity: 1, lineTotal: 12.5 }, { name: 'B', lineTotal: 1.005 }], tax: 1, total: 13.5 }),
    )
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(r.value.items.map((i) => i.lineTotalCents)).toEqual([1250]) // B dropped
    expect(r.value.taxCents).toBe(100)
    expect(r.value.warnings.join()).toMatch(/price of "B"/)
  })

  it('missing total → null (host must type it), missing charges → 0', () => {
    const r = parseExtraction(JSON.stringify({ items: [{ name: 'A', lineTotal: '1.00' }] }))
    expect(r.ok && r.value.printedTotalCents).toBeNull()
    expect(r.ok && [r.value.taxCents, r.value.feesCents, r.value.discountCents, r.value.printedTipCents]).toEqual([0, 0, 0, 0])
  })

  it('a negative or unreadable amount is not trusted', () => {
    const r = parseExtraction(JSON.stringify({ items: [{ name: 'A', lineTotal: '-3.00' }], tax: 'abc', total: '$1,000.00' }))
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(r.value.items).toEqual([])
    expect(r.value.taxCents).toBe(0)
    expect(r.value.printedTotalCents).toBe(100000)
    expect(r.value.warnings).toHaveLength(2)
  })

  it('bad quantity → 1; bad currency → null; empty name → placeholder', () => {
    const r = parseExtraction(
      JSON.stringify({ currency: 'dollars', items: [{ name: '  ', quantity: -2, lineTotal: '1.00' }], total: '1.00' }),
    )
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(r.value.currency).toBeNull()
    expect(r.value.items[0]).toMatchObject({ name: 'Item 1', quantity: 1 })
  })

  it('rejects non-JSON and wrong shapes', () => {
    expect(parseExtraction('I cannot read this receipt.')).toMatchObject({ ok: false })
    expect(parseExtraction('{ not json }')).toMatchObject({ ok: false })
    expect(parseExtraction(JSON.stringify({ items: 'none' }))).toMatchObject({ ok: false })
  })
})
