# Settle — build plan (proposal, waiting for approval)

## 1. Core idea in one paragraph

Each bill gets its **own real-time room** (a Durable Object called `bill:<billId>`,
where `billId` is a random, unguessable id). Everyone with the link who is
signed in can **read** that room live. **Nobody writes to it directly from the
browser.** Every change (extract items, edit items, claim, unclaim, finalize)
goes through a **server action**: a small worker function that first checks
"is this caller allowed to do this, and is the bill in the right state?", then
writes. The browser only sends requests. The worker decides. All money math
is in **one pure file** (`src/lib/money.ts`) that uses whole cents only and
has unit tests.

## 2. Data model

**Per-bill room `bill:<billId>`**

| Collection | One row per | Key fields |
|---|---|---|
| `bill` | bill (row id = `billId`) | `hostId`, `hostName`, `status` (`draft` → `open` ⇄ `needs_fix` → `finalizing` → `finalized`), `currency` (label only), `taxCents`, `tipCents`, `totalCents`, `receiptKey`, `extraction` (status/error), `result` (JSON snapshot written at finalize) |
| `items` | receipt line | `name`, `quantity`, `lineTotalCents`, `position`, `source` (`llm`/`host`) |
| `claims` | (item, person) pair | `itemId`, `userId`, **`uniqueOn: ['itemId','userId']`** |
| `participants` | person in the bill (row id = `userId`) | `userId`, `displayName`, `joinedAt` (sets tie-break order) |

**Main room `app:<APP_ID>`** (small): `myBills` (host's bill list, `read: 'own'`)
and `extractionUsage` (per-host daily count, used for rate limiting).

Money is always **integer cents**. We never store dollars as floats.

## 3. Roles and permissions (all enforced on the server)

- **Schema rules (bill room):** signed-in `member`: `read: true`; `create/update/delete: false`
  on every collection. Signed-out (`'*'` / `viewer`): no access. That makes the
  room **read-only from every browser**. Reading needs the link (the unguessable
  room id) and a sign-in.
- **Server actions do the authorization**, because schema rules can't express
  "only the host of *this* bill" or "only while the bill is open":
  - `createBill`, `extractReceipt`, `upsertItem`, `deleteItem`, `setTaxTip`,
    `openBill`, `finalizeBill` → refuse unless `caller === bill.hostId`.
  - `joinBill`, `setClaim(itemId, claimed: boolean)` → the user id always comes
    from the verified login token (`ctx.userId`), **never from the request body**,
    so a guest can only ever create or delete *their own* claim rows.
- The host is **not** a platform admin. "Host" is just `bill.hostId`, set from the
  creator's verified login when the bill is made.

## 4. How concurrent claims are resolved

1. **Claims are rows, not a shared counter.** If Ana and Ben tap "Pizza" at the
   same moment, two separate rows are created. Nothing overwrites anything.
   "Shared" just means more than one row for that item. The room processes
   writes one at a time, so there's nothing to merge.
2. **`setClaim` is "set", not "toggle".** The request says `claimed: true` or
   `false`, so double taps and retries are harmless. A duplicate create is
   refused by `uniqueOn`, and we treat that as "already claimed, OK".
3. **Lock vs. a late claim (the one real race).** We don't have multi-record
   transactions, so we use a "flip the status first, check again after
   writing" pattern:
   - `finalizeBill`: set `status = finalizing` → read claims → compute → read
     claims again; if they changed, recompute (up to 3 tries) → write `result`
     + `finalized`.
   - `setClaim`: check `status == open` → write → **check status again**; if it's
     no longer `open`, delete the row it just wrote and answer "bill is locked".
   - Why this is safe: the room orders every write. A claim written **before**
     the status flip shows up in finalize's re-read. A claim written **after**
     the flip is removed by its own after-write check. So the final totals always
     match the claims that exist.
4. **Host edits mid-claiming:** allowed until finalize. If an edit makes the
   numbers stop adding up, the bill goes to `needs_fix` (claims pause and
   guests see "host is fixing the bill") until it's valid again. Deleting an
   item also deletes its claims.

## 5. Where the money math lives: `src/lib/money.ts`

A pure TypeScript module: no network, no database. The **worker** uses it as
the authority (validate before opening, compute at finalize). The **browser**
uses the same file for the live "your total so far" preview.

- `parseCents("12.30") → 1230`: parsed from the string, never via floats.
  The LLM is asked to return amounts as strings.
- `validate(items, tax, tip, total)` → `{ ok, diffCents }`: exact integer
  check `Σ items + tax + tip === total`. We also flag lines where
  `quantity × unit price ≠ line total` when the receipt shows a unit price.
- `allocate(bill, claims, participants)` → per-person
  `{ itemsCents, taxCents, tipCents, totalCents }`:
  1. **Items:** each person's exact share is Σ(line ÷ number of claimers).
     That's a fraction, computed with `BigInt` so there's no rounding error.
     Turn it into whole cents with **largest remainder**: everyone gets the
     rounded-down amount, then the leftover cents go one at a time to the
     people with the largest dropped fractions.
  2. **Tax**, then **tip**, each split in proportion to the item subtotals,
     using largest remainder again (done separately, so the tax column and
     the tip column each add up exactly).
  3. **Tie-break** (equal fractions): participant join order, then `userId`.
     It's deterministic and documented.
  4. Every person's total sums to the bill total, always. Each person is
     within 1 cent of their exact fair share per column.
  5. Edge cases: item subtotal = 0 but tax > 0 → split equally; finalize
     is refused while any item is unclaimed (the host gets a "split unclaimed
     among everyone" button).
- **Unit tests** (`src/lib/money.test.ts`, run with `npm run test:unit`):
  $10.00 split 3 ways, $0.01 split 3 ways, $0.02 split 3 ways, tax that
  doesn't divide evenly, one item shared by everyone, one person claiming
  everything, 0 tax/0 tip, zero-price item, ties in remainders, large bills,
  and a **property test**: random bills always sum exactly and each person is
  within 1 cent of their exact share.

## 6. Receipt extraction (Anthropic vision)

1. The browser shrinks the photo (longest side ≤ 1568 px, JPEG). This saves
   storage (the free plan has 128 MiB), cuts LLM cost, and removes GPS
   metadata.
2. It uploads to **private** storage (`useR2Files()`, scope `'self'`), so only
   the host can read it.
3. `extractReceipt` action: host check → per-host daily cap → reads the file
   with `appFiles` (worker side) → sends it as a base64 `image` content block to
   `anthropic/chat-completion` → expects **JSON only** → checks it with `zod`
   → converts amounts to cents → saves items as a **draft**.
4. The LLM's numbers are treated as a suggestion. `money.ts` re-checks
   everything. If the numbers don't add up, the host sees "off by $0.07" and
   can't share until they're fixed.

## 7. Pages

| Route | Who | What |
|---|---|---|
| `/` | anyone | static landing page |
| `/new` | host (signed in) | upload → extracting… → editable items table with a live "adds up ✓ / off by $X" banner → **Open for claims** (disabled until valid) → link + QR (`qrcode` npm package, no integration needed) |
| `/b/:billId` | anyone with the link (signs in to take part) | items with claimer avatars and an "unclaimed" badge, tap to claim, sticky "your total", who's here now (`usePresenceRoom`), host toolbar (edit / finalize) |
| `/b/:billId` (finalized) | everyone | locked; each person's breakdown and total |
| `/bills` | host | the host's bills |

## 8. Integrations

- **Use:** `anthropic/chat-completion` (vision) and `email/send` (optional
  summary after finalize; one email per person, using their account email,
  read server-side and never sent to other browsers). Email failures never
  block finalize.
- **Built-in, not an integration:** file storage (`useR2Files` / `appFiles`).
- **Don't use:** currency conversion. No exchange-rate integration exists, and
  it wouldn't help a single-currency bill (see NOTES.md).
- **Secrets:** none. The integration proxy holds the Anthropic and email keys.
  `.dev.vars` and `~/.deepspace/*` stay out of git (already in `.gitignore`).

## 9. Things the platform (or the spec) makes hard

1. **"Just a name" guests aren't possible with server-enforced "own claims".**
   Signed-out users get a temporary id for one connection only, and server
   actions refuse them. Options are in Decision 1 below.
2. **No permission rules that depend on bill state or bill host**, so those
   checks live in server actions (section 3).
3. **No multi-record transactions**, hence the lock pattern in section 4.3.
4. **Image input to the LLM isn't documented.** It should work given the
   schema, but it's the **first thing to test**.
5. **Uploads don't work locally until the first deploy**, so we deploy a
   "hello world" early.
6. **Server actions only reach the main room out of the box.** We change
   `src/server/action-routes.ts` so tools can target `bill:<id>`, with the id
   checked against a strict pattern.
7. **You (the app owner) pay for every LLM call and email.** Hence the per-host
   daily cap and disabled buttons while a request is in flight.
8. **Guests can't see the receipt photo** while it's private. Guests see the
   item list. Only the host sees the image.
9. **Spec note (not the platform):** many receipts don't print a tip, and some
   have discounts or service fees. As written, "items + tax + tip = total"
   only works if the tip is on the receipt (Decision 4).

## 10. Decisions I need from you

1. **Guest identity.** (A, recommended) Guests sign in with Google/GitHub,
   one tap from the bill link. Server-enforced "own claims" works, and we get
   their email for summaries. (B) Name-only guests through our own signed
   guest tokens and custom worker routes. Lower friction, but it means writing
   our own auth: more code to defend in an interview, and more risk.
2. **One room per bill (recommended) vs. one shared room.** With one shared
   room and `read: true`, any signed-in user could list every bill. Locking
   that down would mean copying participant lists onto every item.
3. **Where the code lives.** This is locked in at the first deploy: DeepSpace
   cloud repo (default) or GitHub. If the assessment wants a GitHub repo, add
   the remote **before** the first deploy.
4. **Tip handling.** (A, recommended) The validation check is
   `items + tax (+ fees − discounts) = printed total`, and the host adds the
   tip on top. (B) Your spec as written: the tip must be on the receipt.

## 11. Build order (after approval)

1. Log in → `app init` → tiny "hello world" deploy (unlocks uploads).
2. **Spikes:** (a) send a real receipt image through `integrations invoke
   anthropic/chat-completion`; (b) confirm a server action can write into
   `bill:<id>` and the write shows up live in a second browser tab.
3. `money.ts` + unit tests (written before any UI).
4. Schemas and server actions, with permission tests (guest tries to edit an
   item → refused; guest tries to claim for someone else → impossible).
5. Pages, QR, presence.
6. Email summary.
7. Two-user Playwright test of a simultaneous claim plus finalize.
