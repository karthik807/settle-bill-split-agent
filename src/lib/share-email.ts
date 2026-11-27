/**
 * Build the "your share" email for ONE person from the FROZEN bill result.
 * Pure function, unit-tested in share-email.test.ts.
 *
 * Privacy rules (enforced here, checked by tests):
 *  - only the recipient's own items and amounts
 *  - no other person's name or amount, no host address
 *  - item names come from receipts/hosts, so they are HTML-escaped
 */

import type { BillResult } from './bill-types'
import { money } from './format'

export interface ShareEmail {
  subject: string
  text: string
  html: string
}

export function buildShareEmail(
  result: BillResult,
  userId: string,
  billTitle: string,
  currency: string | null,
  billUrl: string,
): ShareEmail | null {
  const me = result.people.find((p) => p.userId === userId)
  if (!me) return null
  const mine = result.items.filter((i) => i.claimers.includes(userId))
  const m = (c: number) => money(c, currency)
  const title = billTitle.slice(0, 80)

  const lines: [string, number][] = [['Items', me.itemsCents]]
  if (me.taxCents) lines.push(['Tax', me.taxCents])
  if (me.feesCents) lines.push(['Fees', me.feesCents])
  if (me.discountCents) lines.push(['Discount', me.discountCents])
  if (me.tipCents) lines.push(['Tip', me.tipCents])

  const itemText = mine.map((i) => `  - ${i.name}${i.claimers.length > 1 ? ` (shared ${i.claimers.length} ways)` : ''}`)
  const text = [
    `Your share of "${title}" is ${m(me.totalCents)}.`,
    '',
    'What you had:',
    ...itemText,
    '',
    ...lines.map(([k, v]) => `${k}: ${m(v)}`),
    `Total: ${m(me.totalCents)}`,
    '',
    `See the bill: ${billUrl}`,
    '',
    'Sent by Settle because you asked for it. Shared items are split equally; tax, fees and tip are shared in proportion.',
  ].join('\n')

  const esc = (s: string) =>
    s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;')
  const html = `<!doctype html><html><body style="font-family:system-ui,sans-serif;color:#111;max-width:480px">
<p>Your share of <strong>${esc(title)}</strong> is <strong>${esc(m(me.totalCents))}</strong>.</p>
<p style="margin-bottom:4px">What you had:</p>
<ul style="margin-top:0">${mine
    .map((i) => `<li>${esc(i.name)}${i.claimers.length > 1 ? ` <span style="color:#666">(shared ${i.claimers.length} ways)</span>` : ''}</li>`)
    .join('')}</ul>
<table style="border-collapse:collapse">${lines
    .map(([k, v]) => `<tr><td style="padding:2px 16px 2px 0">${k}</td><td style="text-align:right">${esc(m(v))}</td></tr>`)
    .join('')}<tr><td style="padding:6px 16px 2px 0"><strong>Total</strong></td><td style="text-align:right"><strong>${esc(m(me.totalCents))}</strong></td></tr></table>
<p><a href="${esc(billUrl)}">See the bill</a></p>
<p style="color:#666;font-size:12px">Sent by Settle because you asked for it.</p>
</body></html>`

  return { subject: `Your share of ${title}: ${m(me.totalCents)}`, text, html }
}
