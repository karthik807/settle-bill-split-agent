# Settle

Split a group bill from a photo of the receipt, live.

The host snaps the receipt. A vision model transcribes the items, and the app
checks, to the cent, that items + tax + fees − discounts (+ printed tip)
equal the printed total. Sharing stays blocked until it does. The host then
shares a link. Everyone signs in and taps what they had. Shared items split
equally, and tax, fees, discount and tip are shared in proportion. When the
host finalizes, the bill locks and each person's total is frozen. The totals
always add up to the bill exactly.

**Live:** https://settle-bill-split.app.space

Built on [DeepSpace](https://docs.deep.space) (Cloudflare Workers + Durable
Objects), React, TypeScript.

## Run it

Needs Node 22.15+, 24 or 26, npm 11.6+, and a DeepSpace login
(`npx deepspace auth login`, GitHub or Google).

```bash
npm install
npx deepspace dev start     # app + worker at http://localhost:5173
npm run test:unit           # money math, receipt parser, email rules (vitest)
npx deepspace test run      # smoke + api Playwright specs
npx deepspace test run all  # every spec, incl. two/three-user flows
```

The multi-user specs need `@deepspace.test` accounts named `Settle Host`,
`Settle Guest A` and `Settle Guest B`. To create them, run
`npx deepspace test accounts create --email <name>@deepspace.test --name "<Name>" --password-stdin`
and pipe the password in. Receipt scanning and file uploads in local dev work
only after the app has been deployed once (a platform requirement).

## Run your own copy

`npm run test:unit` needs no login or registration. It works straight from a clone.

To run the app or the Playwright specs from a clone, note that `wrangler.toml`
contains this app's id (`DEEPSPACE_APP_ID`), so commands would act on the
original app. A different account must make a separate copy:

1. `npx deepspace app init --new-id`. This writes a fresh app id, giving the
   copy its own data and secrets.
2. Pick your own unique `name` in `wrangler.toml` (it becomes `<name>.app.space`).
3. Set `[vars].APP_NAME` in `wrangler.toml` to that same name. The summary
   email builds its link from it. `APP_NAME` in `src/constants.ts` is only the
   on-screen name ("Settle"), so change it if you like.

This path comes from the DeepSpace docs (app identity guide). It has **not**
been tested from a clone.

## Architecture

- **One room per bill.** Each bill is its own Durable Object, `bill:<uuid>`. The id is
  made on the server (`crypto.randomUUID()`), and the link is the access key.
- **Browsers only read.** Bill collections (`src/schemas/bill-schemas.ts`) deny
  create/update/delete to every role. Signed-out visitors can't read them at all.
- **Server actions write** (`src/actions/bill-actions.ts`). Each one checks who you
  are (verified token) and the bill's state: host-only edits, claims only while
  open, claims always keyed to the caller, so nobody can claim for someone else.
- **Room guard** (`src/server/room-tools.ts`): actions can open only the main room
  or `bill:` + a lowercase v4 UUID.
- **Concurrent claims** are rows (`${itemId}:${userId}`, unique), not counters, so
  simultaneous taps on one item never overwrite each other.
- **Finalize** flips the status first, reads the claims until two reads match, then
  freezes the totals into `bill-meta.result`. After that, the page shows only that snapshot.
- **Money** (`src/lib/money.ts`): integer cents, one rounding rule (largest
  remainder, ties to whoever joined first). It's pure and shared by the server
  and the browser. Unit tests include a 5,000-bill property test.
- **LLM output is never trusted for math.** `src/lib/receipt.ts` parses amounts as
  strings into cents, and `validateBill` decides. Manual entry works without the LLM.
- **Paid calls** (Anthropic, email) run only server-side, with per-user daily caps.
  The browser integration proxy refuses owner-billed integrations.

## Deliberately not built

- **Payments.** Settle tells people what they owe. Moving money adds
  regulation, fees and fraud handling, which is outside a bill-splitter's job.
- **Accounts beyond sign-in.** Guests sign in with Google or GitHub. A name-only
  guest has no stable identity the server could check, so "you can only change
  your own claims" couldn't be enforced.
- **Currency conversion.** The platform has no exchange-rate integration, and a
  bill is paid in one currency. Converting would add rate timing and extra
  rounding, working against "adds up to the cent". The currency is a label only.
- **QR code.** A "Copy invite link" button covers sharing.
- **Per-item tax.** Tax is shared in proportion to each person's items. Receipts
  where only some items are taxed would need taxed/untaxed flags on each item.

## Known limitations

- On grocery receipts where only some items are taxed, proportional tax is
  slightly unfair (see above). At restaurants, where everything is taxed, it's exact.
- Every person's per-column share is within 1¢ of exact. Their overall total can
  be off by a few cents (at most 1¢ per column), but the totals always add up.
- Zero-decimal currencies (JPY, KRW) would display a meaningless ".00".
- The vision model has been tested on two receipts (one synthetic, one real
  grocery photo). Item names come through as the till prints them.
- The host's receipt photo once failed to load intermittently in testing (cause
  not found). It retries once, then shows "Couldn't load the photo".
- The race test shows every claim that reported success is in the final
  result. It does not prove that the claim's check after writing is
  necessary; that window never occurred in testing.
- Email summaries are opt-in, one per person to their own account address, 3 a day.

Design notes and a task-by-task log are in `PLAN.md` and `NOTES.md`.
