/**
 * emailMyShare: opt-in, one email to the CALLER's own account address.
 *
 * Kept free of worker runtime imports so it can be unit-tested with in-memory
 * fake tools (email-share.test.ts); the fake's `integration()` is the stub at
 * the external boundary, so automated tests never send real email.
 *
 * Rules:
 *  - caller must be in bill-people AND the bill must be finalized
 *  - address = the caller's users row in the MAIN room (via ctx.userId).
 *    Never from the request, never returned, never written to a bill room.
 *  - content comes from the frozen bill-meta.result, and only the caller's share
 *  - cap: EMAIL_DAILY_CAP per user per UTC day, counted per attempt
 *  - bill-meta.emailStatus records only { [userId]: 'sent' | 'failed' }
 */

import type { ActionResult, ActionTools } from 'deepspace/worker'
import type { BillMeta } from '../lib/bill-types'
import { buildShareEmail } from '../lib/share-email'

export const EMAIL_DAILY_CAP = 3

export interface EmailShareInput {
  userId: string
  billId: string
  /** The bill's room (bill:<billId>). */
  room: ActionTools
  /** The main room (users rows, email-usage counter). */
  main: ActionTools
  /** Absolute app origin for the link in the email. */
  origin: string
  now?: Date
}

const fail = (error: string, code: string): ActionResult => ({ success: false, error, code }) as ActionResult

export async function emailMyShareCore(input: EmailShareInput): Promise<ActionResult> {
  const { userId, billId, room, main, origin } = input

  const got = await room.get<BillMeta>('bill-meta', billId)
  if (!got.success) return fail('Unknown bill.', 'not_found')
  const bill = got.data.record.data
  const member = await room.get('bill-people', userId)
  if (!member.success) return fail('Only people on this bill can email themselves a summary.', 'forbidden')
  if (bill.status !== 'finalized' || !bill.result) return fail('The bill is not settled yet.', 'wrong_state')

  const email = buildShareEmail(bill.result, userId, bill.title, bill.currency, `${origin}/b/${billId}`)
  if (!email) return fail("You didn't have any items on this bill, so there's nothing to send.", 'no_share')

  // Daily cap (owner pays for email). Count the attempt before sending.
  const day = (input.now ?? new Date()).toISOString().slice(0, 10)
  const usageId = `${userId}:${day}`
  const usage = await main.get<{ count?: number }>('email-usage', usageId)
  const used = usage.success ? (usage.data.record.data.count ?? 0) : 0
  if (used >= EMAIL_DAILY_CAP) {
    return fail(`You can send at most ${EMAIL_DAILY_CAP} summaries a day. Try again tomorrow.`, 'rate_limited')
  }
  await main.create('email-usage', { userId, day, count: used + 1 }, usageId)

  // The address: server-side only, from the caller's own users row.
  const me = await main.get<{ email?: string }>('users', userId)
  const to = me.success ? me.data.record.data.email : undefined
  if (!to || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(to)) {
    await recordStatus(room, billId, userId, 'failed')
    return fail("Your account doesn't have an email address we can send to.", 'no_address')
  }

  // No from (the platform sets it), no reply_to, no cc/bcc.
  const sent = await main.integration('email/send', { to, subject: email.subject, text: email.text, html: email.html })
  await recordStatus(room, billId, userId, sent.success ? 'sent' : 'failed')
  if (!sent.success) return fail("We couldn't send the email right now. Please try again later.", 'send_failed')
  return { success: true, data: { status: 'sent' } }
}

/**
 * emailStatus is ONE JSON field shared by everyone on the bill, so two people
 * pressing at once could overwrite each other's entry (read-modify-write).
 * Each writer re-reads after writing and re-applies its own entry if it was
 * lost (bounded).
 */
async function recordStatus(room: ActionTools, billId: string, userId: string, status: 'sent' | 'failed') {
  for (let i = 0; i < 4; i++) {
    const cur = await room.get<BillMeta>('bill-meta', billId)
    if (!cur.success) return
    const map = { ...(cur.data.record.data.emailStatus ?? {}) }
    if (map[userId] === status && i > 0) return
    map[userId] = status
    await room.update('bill-meta', billId, { emailStatus: map })
    const check = await room.get<BillMeta>('bill-meta', billId)
    if (check.success && check.data.record.data.emailStatus?.[userId] === status) return
  }
}
