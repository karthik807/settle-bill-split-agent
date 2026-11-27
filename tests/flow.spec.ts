import { test, expect } from 'deepspace/testing'

/**
 * The core flow, driven through the UI like a person would, with MANUAL item
 * entry (the no-LLM fallback). Host + one guest, both live.
 *
 * Bill: Burger 12.50 (guest), Salad 8.99 (host), Nachos 10.01 (both)
 *       tax 2.87, printed total 34.37, +18% extra tip = 5.67 → grand 40.04
 */
test('host types a bill, guest claims live, host finalizes, totals add up', async ({ users }) => {
  test.setTimeout(90_000)
  const [host, guest] = await users(['Settle Host', 'Settle Guest A'])
  const h = host.page
  const g = guest.page

  // Host: start a bill.
  await h.goto('/home')
  await h.getByTestId('start-bill').click()
  await expect(h).toHaveURL(/\/b\/[0-9a-f-]{36}$/)
  const url = h.url()
  await expect(h.getByTestId('host-setup')).toBeVisible()

  // Guest opens the link early: sees "setting up" and items appearing live.
  await g.goto(url)
  await expect(g.getByTestId('guest-waiting')).toBeVisible({ timeout: 20_000 })

  // Host types items by hand.
  for (const [name, price] of [
    ['Burger', '12.50'],
    ['Salad', '8.99'],
    ['Nachos', '10.01'],
  ]) {
    const row = h.getByTestId('new-item')
    await row.getByLabel('Item name').fill(name)
    await row.getByLabel('Line price').fill(price)
    await row.getByRole('button', { name: 'Add' }).click()
    await expect(h.getByTestId('edit-item').getByLabel('Item name').last()).toHaveValue(name)
  }
  await expect(g.getByTestId('preview-item')).toHaveCount(3)

  // Wrong total → blocked, with the exact difference shown.
  await h.getByTestId('tax').fill('2.87')
  await h.getByTestId('printed-total').fill('34.38')
  await h.getByTestId('save-charges').click()
  await expect(h.getByTestId('validation')).toHaveAttribute('data-ok', 'false')
  await expect(h.getByTestId('validation')).toContainText('Off by $0.01')
  await expect(h.getByTestId('open-bill')).toBeDisabled()

  // Fix it, add an 18% extra tip, share.
  await h.getByTestId('printed-total').fill('34.37')
  await h.getByRole('radio', { name: '%' }).click()
  await h.getByTestId('extra-tip').fill('18')
  await h.getByTestId('save-charges').click()
  await expect(h.getByTestId('validation')).toHaveAttribute('data-ok', 'true')
  await h.getByTestId('open-bill').click()
  await expect(h.getByTestId('bill-status')).toHaveText('Claiming')
  await expect(g.getByTestId('claim-board')).toBeVisible()

  const item = (p: typeof h, name: string) => p.locator(`[data-testid="claim-item"][data-item-name="${name}"]`)

  // Claims, seen live by the other person.
  await item(g, 'Burger').click()
  await item(h, 'Salad').click()
  await item(g, 'Nachos').click()
  await item(h, 'Nachos').click()
  await expect(item(h, 'Burger').getByTestId('claimers')).toContainText('Settle Guest A')
  await expect(item(g, 'Salad').getByTestId('claimers')).toContainText('Settle Host')
  await expect(item(g, 'Nachos').getByTestId('claimers')).toContainText('split 2 ways')
  await expect(h.getByTestId('unclaimed-count')).toHaveText('Everything is claimed')

  // Finalize.
  await h.getByTestId('finalize').click()
  await h.getByRole('button', { name: 'Finalize' }).last().click()
  await expect(h.getByTestId('bill-status')).toHaveText('Settled')
  await expect(g.getByTestId('bill-status')).toHaveText('Settled')

  // Same frozen numbers on both screens, and they add up to 40.04.
  const amounts = async (p: typeof h) =>
    (await p.getByTestId('person-amount').allTextContents()).map((t) => Math.round(Number(t.replace('$', '')) * 100))
  const hostView = await amounts(h)
  const guestView = await amounts(g)
  expect(hostView.reduce((a, b) => a + b, 0)).toBe(4004)
  expect([...guestView].sort()).toEqual([...hostView].sort())

  // Locked: no claim buttons any more.
  await expect(g.getByTestId('claim-item')).toHaveCount(0)

  // "Email me my share": action stubbed IN THE BROWSER, so no real email.
  // Failure first (page must keep working), then success.
  let calls = 0
  await g.route('**/api/actions/emailMyShare', (route) => {
    calls++
    return route.fulfill({
      json: calls === 1
        ? { success: false, error: "We couldn't send the email right now. Please try again later.", code: 'send_failed' }
        : { success: true, data: { status: 'sent' } },
    })
  })
  await g.getByTestId('email-my-share').click()
  await expect(g.getByTestId('email-message')).toHaveText(/couldn't send/)
  await expect(g.getByTestId('results')).toBeVisible()
  await g.getByTestId('email-my-share').click()
  await expect(g.getByTestId('email-message')).toHaveText('Sent to the email on your account.')
  expect(calls).toBe(2)
})
