// Where an account shows in the P&L is STORED on the account (owner, 2026-11-18: "account code should not decide
// where an account balance will reflect") — backend lib/accountSection.ts is the one rule; the chart list
// (GET /setup/chart-of-accounts) sends the resolved `plSection` on every row. Never test an account's code here.

export type PlSection = 'revenue' | 'other_income' | 'cost_of_sales' | 'contra_revenue' | 'operating_expense'

/** A running-cost account a payment, voucher or bill line may be booked to. */
export function isOperatingExpenseAccount(a: object): boolean {
  return (a as { plSection?: string | null }).plSection === 'operating_expense'
}

/** An account a supplier bill's expense line may be booked to: operating expense OR cost of sales (owner,
 *  2026-12-10: "It's not showing all expense accounts") — mirrors backend receiving.ts receiptExpenseAccountOk. */
export function isBillExpenseAccount(a: object): boolean {
  const r = a as { code?: string; type?: string; plSection?: string | null; controlledBy?: string | null }
  const n = Number(String(r.code ?? '').slice(0, 4))
  const cos = r.type === 'expense' && r.plSection === 'cost_of_sales' && r.code !== '5040' && r.code !== '5050'
  return !r.controlledBy && (r.plSection === 'operating_expense' || cos) && !(n >= 6200 && n <= 6249) && !(n >= 6990 && n <= 6999)
}
