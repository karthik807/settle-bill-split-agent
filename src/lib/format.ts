import { formatCents } from './money'

/**
 * Display only. Money is always integer cents with 2 decimal places, so this
 * is correct for USD/EUR/GBP-style currencies. Zero-decimal currencies (JPY,
 * KRW) would show a meaningless ".00" (a known limitation, see NOTES.md).
 */
export function money(cents: number, currency?: string | null): string {
  const s = formatCents(cents)
  if (!currency || currency === 'USD') return s.startsWith('-') ? `-$${s.slice(1)}` : `$${s}`
  return `${s} ${currency}`
}
