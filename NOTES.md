# Settle — working notes

A running log of each task: what was done, why, and what went wrong.
Plain language on purpose, so every choice can be explained in an interview.

---

## Task 0 — Setup and research (2026-11-27)

### What I did

1. **Looked for the "deepspace skill".** It wasn't installed on this machine.
   The scaffolder can install it into the project with the `--with-skill`
   flag, so I used that flag. The skill now lives in `.agents/skills/deepspace/SKILL.md`.
   It is short and mostly says "read docs.deep.space, append `.md` to a page URL".
2. **Scaffolded the app in place:** `npx create-deepspace@latest . --with-skill`
   (starter template, SDK `deepspace 0.44.2`, Node 24.14).
3. **Renamed the app** from `deepspace` (the folder name) to `settle-bill-split`
   in `wrangler.toml` (`name`, `APP_NAME`), `package.json`, and `src/constants.ts`.
   *Why:* the app name becomes the public subdomain `<name>.app.space` and is
   globally unique, so `deepspace` would be refused. Renaming before
   registration is free. We'll only know the name is free at the first deploy.
4. **Ran `npx deepspace integrations list` and `npx deepspace add --list`.**
   Both work without logging in. Ran `integrations info` on
   `anthropic/chat-completion` and `email/send` to see their real input schemas.
5. **Read the docs** for: installation, auth, permissions, data model,
   real-time sync, presence, file uploads, server actions, external APIs
   (integrations), and the schema/actions reference pages. Also read the
   scaffold's own server code (`src/server/action-routes.ts`,
   `src/server/realtime-routes.ts`), because a few answers only show up there.

### Not done yet (on purpose)

- **Not logged in.** `npx deepspace auth whoami` → "Not logged in on production".
- **App not registered** (`DEEPSPACE_APP_ID` is still `__APP_ID__`).
- **No git commits.** The scaffold ran `git init`. Nothing has been committed.
- **No feature code.** Waiting for plan approval.

### Problems and surprises found

| # | What | Why it matters |
|---|------|----------------|
| 1 | The quickstart doc says the scaffold always installs the skill, but `--help` says it's opt-in (`--with-skill`). | Docs lag the CLI. The CLI `--help` is the source of truth for the installed version. |
| 2 | The folder name became the app name (`deepspace`). | Fixed by renaming (see step 3). |
| 3 | **Signed-out visitors get a temporary id (`anon-<uuid>`) for one connection only**, and the docs say never to save it. | A "name-only" guest has no stable identity the server can check, so "guests can only change their own claims" can't be enforced for signed-out users. See PLAN.md, Decision 1. |
| 4 | **Server actions need a signed-in caller** (HTTP 401 otherwise) and run with permissions switched off. | Any privileged step (claiming, finalizing) needs a signed-in user, and the action code must do its own ownership checks. |
| 5 | Server action tools are hard-coded to the main room `app:<APP_ID>` in `src/server/action-routes.ts`. | If each bill gets its own room (recommended), that file needs a small change to accept a bill room id. It's app code, not SDK code, so we can change it. |
| 6 | Collection permissions can't look at another record. There's no rule like "only if the bill is still open" or "only the host of this bill". `create` is just true/false per role. | "Only the host edits items" and "locked after finalize" have to be checked in server actions, not in schema rules. |
| 7 | The docs have **no example of sending an image to the LLM**. Confirmed by searching the full docs file (`llms-full.txt`). The `anthropic/chat-completion` schema accepts a free-form content-block array. | A standard Anthropic `image` block should work, but this is unverified. First thing to test after login. |
| 8 | The `anthropic/chat-completion` schema has no `tools` or structured-output field, only `model`, `max_tokens`, `messages`, `system`, `temperature`. | We ask for JSON in plain text and check it with `zod`. That's fine, because we never trust the model's numbers anyway. |
| 9 | Email sender conflict: the docs say send from `<app-name>@app.space`, but the live catalog says the sender is always `notifications@updates.app.space` and any `from` is ignored. | Trust the live catalog. Use `reply_to` for the host's address. |
| 10 | File uploads return 401 in local dev **until the app has been deployed once**. | An early "hello world" deploy is needed before building the upload flow. |
| 11 | `'self'` scope files can only be read by the uploader. `'app'` scope files can be read by anyone with the URL. | Guests can't see the receipt photo unless we make it public. Receipts can show card digits, so we keep it private. |
| 12 | Paid integrations (LLM, email) are billed to the **app owner** by default. The platform doesn't rate-limit them. | We need our own per-user limit on receipt extraction. |
| 13 | **The first deploy permanently picks where the code lives**: DeepSpace's cloud repo, or GitHub if a GitHub remote is set. It can't be changed later. | Must decide before the first deploy (see PLAN.md). |
| 14 | `auth whoami` mentions a headless email/password login. The docs say real accounts are GitHub/Google only. Email/password is for `@deepspace.test` test accounts. | Use the browser login. |

### Integration catalog: what's relevant

Providers in the catalog: amazon, anthropic, anymailfinder, apify, cloudconvert,
cloudflare, coinbase, composio, dataforseo, elevenlabs, email, exa, fal, finnhub,
firecrawl, gemini, github, google, latex-compiler, linkedin, livekit, mta, nasa,
newsapi, openai, openai-realtime, openweathermap, polymarket, prospeo, scholar,
serpapi, shotstack, slack, speech, twitterapi, websearch, wikipedia, youtube.

- **Use:** `anthropic/chat-completion` (receipt vision) and `email/send` ($0.013 per email).
- **File storage is not an integration.** It's built in (`useR2Files` in the
  browser, `appFiles` in the worker), and every app gets its own storage.
- **Maybe:** `cloudconvert/convert-file` ($0.0234), only if iPhone HEIC photos
  become a problem. Converting on the device is free and probably enough.
- **Currency conversion: no real integration exists.** `coinbase` only has crypto
  prices in USD and a *list* of fiat currency names. There are no exchange rates.
  `finnhub` is stocks only. Even if one existed, it wouldn't really help: a bill
  is paid in one currency, and converting adds rate timing and extra rounding,
  which works against the "sums to the cent" guarantee. At most it could be a
  display-only "≈ $X" hint. Recommendation: leave it out.

### `deepspace add` features: what's relevant

Nothing is a good match. `file-attachments` and `file-manager` are general file
browsers, more than we need. `useR2Files` directly is simpler. `items` and
`tasks` are different domains. Skip them all and keep the code small enough
to explain.

---

## Task 1 — Approved decisions, money math, LLM spike (2026-11-27)

**Decisions (from the human):** guests sign in with Google/GitHub. One room per
bill, with `billId` made on the server (`crypto.randomUUID`) and room ids checked
against a strict pattern. Source is GitHub (`karthik807/settle-bill-split-agent`).
Tip rule: `items + tax + fees − discounts (+ printed tip) = printed total`, and the
host can add an extra tip (percentage or amount) on top. Extraction starts on
`claude-haiku-5-5`. Manual item entry must work without the LLM. Email comes last
and can never block finalize.

### What I did
1. **Login check:** `auth whoami` → logged in as the account that will own the app.
2. **Read the source-control and app-identity guides** before any permanent step.
   Key facts:
   - The first `deploy` with a GitHub remote **permanently** ties the app to
     that repo. There's no undo; the only way out is a new app id.
   - **Never run `deepspace push`** before that first deploy. It would tie the
     app to DeepSpace's repo instead.
   - Under GitHub source, `deploy` uploads the *working folder*, including
     uncommitted changes. Committing is our own discipline.
   - `app init` registers the app id and makes the first commit if there isn't one.
3. **Secrets audit of every untracked file** before any commit. I grepped for
   API keys, JWTs, private keys, Resend keys, and personal emails/paths: none
   found. `.claude/` only holds a symlink to the skill and `launch.json` (already
   git-ignored, just a dev-server command). Added `.env` / `.env.*` to
   `.gitignore` as a precaution.
4. **Wrote `src/lib/money.ts` + `src/lib/money.test.ts`** (see "How the money math works" below).
5. **Spike (a): image to Claude.** It works. Details below.

### How the money math works (interview version)
- Everything is **integer cents**. Amounts from the LLM are parsed from strings
  by `parseCents`, never via floats (`0.29 * 100` is 28.999… in floating point).
- **One rounding rule, `largestRemainder`:** give everyone their rounded-down
  exact share, then hand out the leftover cents one at a time to whoever had the
  biggest dropped fraction. Ties go to whoever comes first in a fixed order
  (join time, then user id). Fractions are exact (`BigInt`), so there are no
  float errors.
- **Items:** each person's exact share is Σ(line ÷ number of claimers). We round
  **once** over the whole subtotal, not per item. Rounding per item would give
  the same person the spare penny every time (three $1 items split 3 ways would
  cost them $1.02).
- **Tax, fees, discount, tip:** each is split separately in proportion to the
  item subtotals, so each column adds up exactly. A person's total = the sum of
  their columns.
- **Guarantee:** every column sums exactly to the bill, so the totals do too. Each
  person is within 1¢ of their exact fair share *in each column*. Being honest:
  that means their overall total can be a few cents off exact (at most one
  cent per column), but it always adds up.
- **Unclaimed items** sit in an `UNCLAIMED` bucket so the live preview still adds
  up. Finalize will refuse while that bucket isn't empty.
- **Extra tip as a percentage** uses basis points (18% = 1800), so the percentage
  is never a float. It rounds half up, and the base is the pre-tax item subtotal.

### Test results
- `src/lib/money.test.ts`: **63 tests, all passing.** Hand-checked cases
  (`$10.00 / 3`, `1¢ / 3`, `2¢ / 3`, uneven tax, ties, discounts/fees, unclaimed,
  all-free items with tax, 20-person $9,999.99) plus a **property test over
  5,000 random bills**. The property test checks every column sums exactly, checks
  each person against an **independently computed** exact fraction (within 1¢),
  checks nobody pays charges without items, and checks that shuffling claims
  gives the same answer.
- **Mutation check (do the tests actually catch bugs?):** I broke `money.ts` on
  purpose twice. (1) Leftover cents given in fixed order, ignoring remainders →
  3 tests failed, including the property test. (2) Leftover cents dropped → 8+
  tests failed. Restored the file and confirmed it matches byte for byte.
- `tsc --noEmit`: clean.

### Spike (a): receipt image → Claude (works)
- Synthetic receipt (made with macOS `cupsfilter` + `sips`, since no image libraries
  are installed). It has quantity lines, a discount, a 3% service fee, tax, a
  SUBTOTAL line (not an item), and a blank tip line. Printed total is $80.41.
- Sent through `npx deepspace integrations invoke anthropic/chat-completion` as a
  standard base64 `image` content block, model `claude-haiku-5-5`, temperature 0.
- Result: all 5 items correct (quantities and unit prices too), tax 6.37,
  fees 2.30, discount 5.00, tip 0.00, total 80.41. It also added a warning
  explaining the blank tip line. Run through `parseCents` + `validateBill`:
  **`ok: true, diffCents: 0`**. Cost **$0.000438** (1,190 input / 638 output tokens).
- **Gotcha for the real code:** the reply's `content` starts with an (empty)
  `thinking` block. Find the block with `type === "text"`; don't read `content[0]`.
- **Limit of this spike:** it's a clean, computer-made image. A real phone photo
  (crumpled, angled, low light) still needs testing before haiku can be called
  "accurate enough".

### Problems hit
- The scaffold's `vitest.config.ts` won't load until the app is registered (it
  needs the real app id). For now I ran the money tests with a temporary config
  in the scratchpad (no project files changed). After `app init`, `npm run
  test:unit` should work as-is.
- My own test bug: expected `-bill.discountCents`, which is `-0` when the
  discount is 0, and `-0 !== 0` to vitest. Fixed the test (`0 - x`); `money.ts`
  was correct.
- `gh` CLI isn't installed, so pushing uses plain `git` over HTTPS.

### Blocked on the human
Registration, the GitHub push, and the first deploy are permanent or public, so
I stopped to show the exact commands. Spike (b) (a server action writing into
`bill:<id>` and showing up live) needs a deployed app, so it waits too.

---

## Task 2 — Register, deploy, spike (b), server actions, UI (2026-11-27)

### What I did, in order
1. **Git identity for this repo only:** `user.name "karthik ramesh"`,
   `user.email 84334686+karthik807@users.noreply.github.com` (no `--global`).
2. **`npx deepspace app init --json`** → `app_01M8FBJ0AHP2P69V2GS4Z8CCF6`. It made the
   first commit itself with **everything** in the folder (90 files), so the
   "separate commits" planned for money.ts / notes ended up inside it. History
   was not rewritten to split them. A secrets audit ran again before it: clean.
3. **GitHub:** `git remote add origin …settle-bill-split-agent.git` + `git push -u
   origin main` (saved keychain credentials, no prompt).
4. **`deepspace status --json`** showed `sourceInference: "github"`. After the
   human's OK, **first `deepspace deploy`** → live at https://settle-bill-split.app.space.
   That release permanently tied the app to the GitHub repo. `deepspace push` is never used.
5. **Three test accounts** (`settle-host`, `settle-guest-a`, `settle-guest-b`
   @deepspace.test). Passwords were random, piped through stdin, and stored
   by the CLI in `~/.deepspace/test-accounts.json` (outside the repo).
6. Built and tested in this order: room tools → security fix → schemas →
   receipt parser → server actions → action tests → UI → UI flow test →
   real-receipt run → deploy → same tests against the live URL.

### Key design choices (interview version)
- **One room per bill.** `createBill` makes the id on the server with
  `crypto.randomUUID()`. Bill data lives in the `bill:<uuid>` Durable Object.
  `src/server/room-tools.ts` will only open the main room or a room matching
  `^bill:` + lowercase v4 UUID; anything else throws before a Durable Object
  is touched. (That file is the scaffold's tools factory, moved and given a
  `roomId` parameter.)
- **Browsers can't write anything.** Every bill collection has create/update/
  delete = false for every role (even admin). Signed-in members can read.
  Signed-out visitors see nothing. All writes go through
  `src/actions/bill-actions.ts`, which checks: are you the host? Is the bill in
  the right state? Your claim row is always keyed to *your* verified user id.
- **Claims are rows, not counters.** The row id is `${itemId}:${userId}`, plus
  `uniqueOn [itemId, userId]`. Two people tapping the same item make two rows.
  The same person double-tapping hits the same row. `setClaim` takes
  `claimed: true/false` (a target state, not a toggle), so retries are safe.
- **Finalize vs. late taps (a change from PLAN.md).** The plan said a claim
  would "write, check again, then delete itself". Writing it out showed that
  delete could remove a claim finalize had *already counted*. Final rule:
  finalize flips the status to `finalizing`, then reads the claims, then reads
  them **again**, retrying until the two reads match, then freezes the
  snapshot into `bill-meta.result`. `setClaim` refuses to start unless the bill
  is `open`. If it notices *after* writing that the bill was locked, it replies
  "your tap may not count" instead of deleting anything. **After finalize, the
  UI shows only the snapshot**, and leftover claim rows are ignored.
- **Spend lock-down (security fix).** The scaffold's `/api/integrations/*` let
  **any signed-in user** call any owner-billed integration (Anthropic, email…)
  straight from the browser, at the owner's expense. That bypassed the
  per-host daily cap. Owner-billed integrations now get 403 from the browser
  unless marked `browser: true` (none are). Server actions use a separate path.
- **Receipt photo upload:** the browser shrinks it (≤1568 px JPEG, which also
  strips GPS/EXIF) and sends base64 to `extractReceipt`. The **server** stores it
  in the host's *private* folder under a key it chooses. No storage key ever
  comes from the browser.
- **Query paging:** a server-side query returns at most 50 rows / ~30 KB by
  default. `queryAll` follows `nextOffset`, so big bills aren't silently cut off.
  Hard caps: 200 items, 50 people, 20 scans per host per day.
- **Manual entry works with no LLM**, and the flow test uses only manual entry.

### Spike (b): server action → bill room → second user, live
- Local: the guest saw the host's action write **114 ms** after the request started.
- Deployed: **354 ms** and **202 ms** on two runs.

### Real receipt (`~/Desktop/receipt-test/check.jpeg`, never copied into the repo)
A Stop & Shop grocery receipt, phone photo on a bedsheet. The answer key, as I
read it: 8 products + 2×0.05 bag fee, two `$2.00 SAVINGS` lines under the two
honey cashews, `Total After Savings 35.92`, tax 0.16, balance **36.08**.

Run 1 (original prompt), `claude-haiku-5-5`, real path (browser shrink → action → haiku):
- **All 8 items and prices correct.** Tax 0.16, fees 0.10 (bag fee), discount 4.00,
  total 36.08. `validateBill` → **exact, diff 0**. It ignored every trap: "PRICE
  YOU PAY" lines, the 35.92 subtotal, payment lines, "Card Savings 4.00", and
  the year-to-date "2026 CARD SAVINGS $63.94".
- **What was wrong was my prompt, not the reading:** I told it to put *all*
  discounts in one bill-wide `discount`, so the $4.00 that belonged to the
  cashews would have been spread over everyone. **Fixed** the prompt so that
  savings that clearly belong to an item lower that item's price.
Run 2+ (fixed prompt): cashews 6.99 each, discount 0.00, still exact at $36.08. My
synthetic receipt with a *bill-wide* Happy Hour discount still keeps its $5.00
discount (no regression).
- **Still imperfect (not fixed):** (a) names are the till's abbreviations
  (`CTSNK HNYCSW 8Z`). The host can rename them; I deliberately don't ask the
  model to "expand" names, because that invites invented ones. (b) **Tax
  applied only to the Colgate** (`T` flag), but Settle spreads tax in
  proportion over everyone. Correct handling needs taxed/untaxed flags on each
  item. That's a real limitation for grocery receipts; it doesn't matter at
  restaurants, where everything is taxed.
- **Model decision:** haiku was accurate on both receipts, so I did **not**
  move to a bigger model. All Anthropic usage so far: 14 calls, **$0.02**.

### Test results (final run)
- `npm run test:unit` → **75 passed** (money 63, receipt parser 9, scaffold 3).
- `npx deepspace test run all` (local) → **18 passed, 1 skipped** (the local-only
  photo test skips itself without `RECEIPT_PATH`).
- Same specs against **https://settle-bill-split.app.space** → **8/8 passed**,
  including the race test (14 claims before the lock and 52 refused after it;
  every claim that reported success is in the frozen result) and the real
  receipt with the photo-privacy check (host's browser renders it; signed out → 401).

### Problems hit, and honest gaps
- `app init` committed everything at once (above).
- I forgot the `Co-Authored-By` trailer on 4 local commits; I added it with
  `git rebase --exec … --amend` **before** they were ever pushed.
- `deepspace test run` doesn't pass `-g` through to Playwright; I ran whole files instead.
- **Race test, first version, proved nothing:** 0 of 6 claims landed before
  the lock. I rewrote it to stream claims while finalize fires mid-stream, and
  it now requires both sides of the lock to be exercised.
- **Mutation check on the race code: NOT caught.** With `setClaim`'s re-check
  after writing switched off, the race test still passed. That check guards a
  very narrow window (the write has to land after finalize's *second* read),
  which never happened in practice. The check that actually refused the late
  taps is the one *before* writing. The protocol is sound on paper, but I can't
  show that line matters without test-only delays.
- **Photo preview flake:** in 2 of ~9 deployed runs the host's receipt image
  didn't load (`naturalWidth 0`). Once I logged requests, I couldn't make it
  happen again (6 straight passes: same-origin image request with the cookie →
  200). Cause unknown. Added a single retry after 1s as a safety net. It's
  still an open item.
- A heredoc command was blocked by a safety check that couldn't parse it
  (nothing was being deleted). I wrote those two files with the Write tool instead.
- Zero-decimal currencies (JPY, KRW) would display a meaningless ".00". The
  currency is a label only.
- Test bills created by the e2e runs exist in the **deployed** app's storage
  (titles start with `__test__`, owned by the test accounts). Not cleaned up.

### Not built yet (per the cut order)
- **QR code:** not built. The host has a "Copy invite link" button (allowed by the cut order).
- **Email summary:** not built (last in order; must never block finalize).
- `/bills`: folded into `/home` ("Bills you host"), so no separate page.

---

## Task 3 — Push, opt-in email, mobile pass, photo error, README (2026-11-27)

1. **Pushed** the 13 Task-2 commits (`dc5c08f..fac052b main -> main`).

2. **Opt-in "Email me my share"** (`src/actions/email-share.ts`, `src/lib/share-email.ts`).
   - Caller must be in `bill-people` **and** the bill must be `finalized`.
   - Address: read on the server from the caller's **main-room** `users` row
     via `ctx.userId`. It's never taken from the request, never returned, and
     never written to a bill room.
   - Content comes from the frozen `bill-meta.result`: the caller's own items
     and columns only. No other names or amounts, no host address, no
     `reply_to`/`from`/cc/bcc. Item names are HTML-escaped (they come from receipts).
   - Cap: 3 per user per UTC day (`email-usage` collection, main room,
     unreadable by every role), counted per attempt. Email stays
     developer-billed and is never `browser: true`.
   - `bill-meta.emailStatus` = `{ userId: 'sent' | 'failed' }` only. It's one
     JSON field shared by everyone, so a concurrent writer could overwrite
     someone's entry. Each writer re-reads and re-applies its own entry (bounded).
   - The link in the email is built from `env.APP_NAME`, never from the request.
   - **Tests:** 14 vitest cases with in-memory fake tools whose `integration()`
     records the email instead of sending it (the stub at the external
     boundary): non-participant refused, every non-finalized state refused, cap
     and next-day reset, per-user cap, no `@` anywhere in bill-room records,
     no leak of other names/amounts/addresses, failure recorded as `failed`,
     no-address and no-items cases, two simultaneous senders. Real worker
     (Playwright): refused before finalize, refused for a non-participant
     (both before any send). UI: action response stubbed in the browser for
     the failure message, then success. **No real email was sent by any test.**
   - Design choice: the core takes the room tools as arguments, so it's
     testable without the worker runtime. The action is a 10-line wrapper.

3. **Mobile pass at 390×844.** `deepspace test screenshot` can't sign in, so it was
   used for the landing page and signed-out `/home`. A local-only Playwright audit
   (same viewport, test accounts) covered home, host setup, an 8-item claim board
   and results, measuring the four problems:
   - Sideways scroll: **0 px** everywhere. Inputs under 16 px: **none**. Sticky
     total bar: clears the last item by 17 px (not covering).
   - **Tap targets under 44 px: 59 on host setup**, plus nav controls everywhere.
     Fixed on phones only (`sm:`/`md:` keep desktop): Button and Input 44 px, ✕
     and tip-mode buttons `min-w-11`, nav toggle 44×44, brand/account/links 44 px.
     After: **0 small targets on all four screens.**
   - **Found a worse bug:** in the host editor the item name box was **45 px wide**
     ("Ma", "Ca"…), so names were unreadable. The name now gets its own line on phones.

4. **Photo failure message:** after the one retry, "Couldn't load the photo. The
   items above are unaffected." instead of a broken image. Tested by blocking
   `/api/files/*` in the browser after a real scan (local-only test, one haiku call).

5. **README.md** for reviewers: what it is, live URL, how to run, architecture,
   what was deliberately not built and why, known limitations. No personal info.

**Tests after every step:** unit **89 passed**. `deepspace test run all` **20
passed, 1 skipped** (the local-only mobile audit is picked up too; the photo test
skips without `RECEIPT_PATH`). Deployed after steps 1–2, and again at the end.

**For the human:** the one real email send is yours to do from the live UI (see
the final report). It costs $0.013 and counts 1 of your 3 per day.

---

## Verified by me (human)

