import { test, expect } from 'deepspace/testing'
import { act } from './helpers/settle'

// Spike (b): a server action writes into a bill:<uuid> room, and a SECOND
// signed-in browser subscribed to that room sees the write live.
test('action writes into bill room appear live for another user', async ({ users }) => {
  const [host, guest] = await users(['Settle Host', 'Settle Guest A'])
  await host.page.goto('/home') // connects the main room (creates host's users row)

  const created = await act(host.page, 'createBill')
  expect(created.success, created.error).toBe(true)
  const billId = created.data.billId as string
  expect(billId).toMatch(/^[0-9a-f-]{36}$/)

  await guest.page.goto(`/b/${billId}`)
  await expect(guest.page.getByTestId('bill-view')).toHaveAttribute('data-status', 'ready', { timeout: 20_000 })
  await expect(guest.page.getByTestId('bill-item')).toHaveCount(0)

  const name = `__test-${Date.now()}__ Nachos`
  const t0 = Date.now()
  const added = await act(host.page, 'upsertItem', { billId, name, lineTotalCents: 1001 })
  expect(added.success, added.error).toBe(true)

  await expect(guest.page.getByTestId('bill-item')).toHaveText(`${name} 1001`, { timeout: 10_000 })
  console.log(`[spike-b] guest saw host's action write ${Date.now() - t0}ms after the request started`)
})
