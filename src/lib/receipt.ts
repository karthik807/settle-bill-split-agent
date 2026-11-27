/**
 * Receipt extraction: the prompt we send to the vision model, and the STRICT
 * parser for what comes back. Pure code, unit-tested in receipt.test.ts.
 *
 * Trust model: the model only TRANSCRIBES. It returns amounts as strings,
 * exactly as printed; we convert them to integer cents with money.ts
 * `parseCents`, and `validateBill` decides whether the bill adds up. Nothing
 * the model says about arithmetic is ever used.
 */

import { z } from 'zod'
import { MAX_CENTS, parseCents } from './money'

/** First model to try (see NOTES.md for the accuracy record). */
export const EXTRACTION_MODEL = 'claude-haiku-5-5'

export const MAX_ITEMS = 200

export const EXTRACTION_SYSTEM =
  'You transcribe receipt photos into strict JSON. You never do arithmetic.'

export const EXTRACTION_INSTRUCTIONS = `Transcribe this receipt into JSON with exactly this shape:
{
  "merchant": string | null,
  "currency": ISO 4217 code like "USD", or null if unclear,
  "items": [ { "name": string, "quantity": number, "unitPrice": string | null, "lineTotal": string } ],
  "subtotal": string | null,
  "tax": string,
  "fees": string,
  "discount": string,
  "tip": string,
  "total": string,
  "warnings": [ string ]
}
Rules:
- Copy amounts exactly as printed, as strings with digits and at most one dot, no currency symbols or commas (e.g. "1234.50").
- Do NOT calculate, correct, or round anything. Transcribe only.
- items: only things that were purchased. Subtotal, tax, fee, discount, tip, total and payment lines are NOT items.
- quantity: the printed quantity, or 1 if none is shown. lineTotal is the amount printed at the end of the line.
- Item-level savings: when a SAVINGS / coupon / discount line clearly belongs to the item directly above it (often followed by "PRICE YOU PAY"), use that item's price AFTER the saving as its lineTotal, and do NOT count that saving in discount.
- tax: the sum of all tax lines, or "0.00" if none. fees: service charges / surcharges / bag fees, or "0.00". discount: ONLY whole-bill discounts (e.g. "10% off your order"), as a POSITIVE amount, or "0.00".
- Ignore loyalty summaries such as year-to-date savings or points; they are not part of this bill.
- tip: a tip amount only if one is printed or clearly handwritten; a blank tip line means "0.00".
- total: the printed total due. If there is a blank "Total" line after a blank tip line, use the printed total above it.
- Anything you cannot read confidently: add a short note to warnings.
Output only the JSON object. No prose, no code fences.`

const amount = z.union([z.string(), z.number()]).nullable().optional()

/** Loose on types (models sometimes send 12.5 instead of "12.50"); strict on meaning. */
const ExtractionSchema = z.object({
  merchant: z.string().nullable().optional(),
  currency: z.string().nullable().optional(),
  items: z
    .array(
      z.object({
        name: z.string(),
        quantity: z.number().nullable().optional(),
        unitPrice: amount,
        lineTotal: z.union([z.string(), z.number()]),
      }),
    )
    .max(MAX_ITEMS),
  subtotal: amount,
  tax: amount,
  fees: amount,
  discount: amount,
  tip: amount,
  total: amount,
  warnings: z.array(z.string()).optional(),
})

export interface ExtractedItem {
  name: string
  quantity: number
  unitPriceCents: number | null
  lineTotalCents: number
}

export interface Extraction {
  merchant: string | null
  currency: string | null
  items: ExtractedItem[]
  taxCents: number
  feesCents: number
  discountCents: number
  printedTipCents: number
  /** null when the model could not read a total: the host must type it. */
  printedTotalCents: number | null
  /** Model warnings + anything WE had to fix or drop while parsing. */
  warnings: string[]
}

export type ParseResult = { ok: true; value: Extraction } | { ok: false; error: string }

/**
 * Pull the text out of an Anthropic Messages response body. The content array
 * can START with a `thinking` block (seen in the spike), so we look for the
 * first `text` block instead of reading content[0].
 */
export function responseText(body: unknown): string | null {
  const content = (body as { content?: unknown })?.content
  if (!Array.isArray(content)) return null
  const block = content.find(
    (b): b is { type: 'text'; text: string } =>
      !!b && typeof b === 'object' && (b as { type?: unknown }).type === 'text' &&
      typeof (b as { text?: unknown }).text === 'string',
  )
  return block ? block.text : null
}

/** Strict parse of the model's JSON text into integer cents. */
export function parseExtraction(text: string): ParseResult {
  const json = extractJsonObject(text)
  if (json === null) return { ok: false, error: 'The model did not return JSON.' }

  let raw: unknown
  try {
    raw = JSON.parse(json)
  } catch {
    return { ok: false, error: 'The model returned malformed JSON.' }
  }
  const parsed = ExtractionSchema.safeParse(raw)
  if (!parsed.success) return { ok: false, error: 'The model returned JSON in an unexpected shape.' }
  const r = parsed.data

  const warnings = [...(r.warnings ?? [])].map((w) => w.slice(0, 300)).slice(0, 20)
  const money = (v: string | number | null | undefined, label: string, fallback: number | null): number | null => {
    if (v === null || v === undefined || v === '') return fallback
    const cents = parseCents(typeof v === 'number' ? numberToMoneyString(v) : v)
    if (cents === null || cents < 0) {
      warnings.push(`Could not read ${label} ("${String(v).slice(0, 40)}"); please enter it.`)
      return fallback
    }
    return cents
  }

  const items: ExtractedItem[] = []
  r.items.forEach((it, i) => {
    const name = it.name.trim().slice(0, 120) || `Item ${i + 1}`
    const line = money(it.lineTotal, `the price of "${name}"`, null)
    if (line === null) return // dropped; warning already recorded
    const q = it.quantity
    items.push({
      name,
      quantity: q !== null && q !== undefined && Number.isFinite(q) && q > 0 && q <= 10_000 ? q : 1,
      unitPriceCents: money(it.unitPrice, `the unit price of "${name}"`, null),
      lineTotalCents: line,
    })
  })

  return {
    ok: true,
    value: {
      merchant: r.merchant?.trim().slice(0, 120) || null,
      currency: normalizeCurrency(r.currency),
      items,
      taxCents: money(r.tax, 'the tax', 0)!,
      feesCents: money(r.fees, 'the fees', 0)!,
      discountCents: money(r.discount, 'the discount', 0)!,
      printedTipCents: money(r.tip, 'the tip', 0)!,
      printedTotalCents: money(r.total, 'the total', null),
      warnings,
    },
  }
}

/** Accept a bare object, or one wrapped in ```json fences / leading prose. */
function extractJsonObject(text: string): string | null {
  const start = text.indexOf('{')
  const end = text.lastIndexOf('}')
  if (start === -1 || end <= start) return null
  return text.slice(start, end + 1)
}

/** 12.5 → "12.50". Only used when a model sends a JSON number; refuses >2dp. */
function numberToMoneyString(n: number): string {
  if (!Number.isFinite(n) || Math.abs(n) * 100 > MAX_CENTS) return 'invalid'
  const s = String(n)
  return /e/i.test(s) ? 'invalid' : s
}

function normalizeCurrency(c: string | null | undefined): string | null {
  const v = c?.trim().toUpperCase()
  return v && /^[A-Z]{3}$/.test(v) ? v : null
}
