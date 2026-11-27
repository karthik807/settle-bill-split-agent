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

## Verified by me (human)

