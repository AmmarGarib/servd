// "Issued on receipt" is RETIRED as an option (owner, 2026-12-10: "Lets remove this as an option. Im down to log
// everything as stock … And when it runs low, we'll know"). Every ingredient and packaging item is held as stock:
// a delivery opens a lot (Dr 12x0), a prep batch and a sale draw it, a count corrects it.
//
// This boot step switches the tick OFF on every item that still carries it (idempotent — nothing left to do after the
// first run). It posts NOTHING and brings nothing back: what was expensed at delivery stays expensed, what an item
// holds today stays on its lots. One audit row per company names the items, so the old state can be read back.
//
// NOT touched: non-food items (cleaning, stationery, gas) — lib/inventoryClass.ts expenses those at receipt by their
// CATEGORY, a separate rule with its own account; and a PO line the requester marks as an expense at receipt.

import { serviceClient as prisma } from '../../lib/prisma.js'
import { audit } from '../../lib/audit.js'

export const ISSUE_ON_RECEIPT_RETIRED = 'ISSUE_ON_RECEIPT_RETIRED'
export const ISSUE_ON_RECEIPT_RETIRED_MESSAGE =
  '"Issued on receipt" is no longer an option — every ingredient and packaging item is held as stock. Receive it, and a count corrects what is on hand.'

export async function retireIssueOnReceipt(): Promise<{ companies: number; items: number }> {
  const ticked = await prisma.inventoryItem.findMany({
    where: { issueOnReceipt: true, NOT: { category: 'non_food' } },
    select: { id: true, name: true, tenantId: true },
  })
  if (ticked.length === 0) return { companies: 0, items: 0 }
  const byCompany = new Map<string | null, typeof ticked>()
  for (const i of ticked) byCompany.set(i.tenantId, [...(byCompany.get(i.tenantId) ?? []), i])
  let items = 0
  for (const [tenantId, list] of byCompany) {
    const r = await prisma.inventoryItem.updateMany({
      where: { id: { in: list.map((i) => i.id) }, issueOnReceipt: true }, data: { issueOnReceipt: false },
    })
    items += r.count
    await audit({
      category: 'identity', action: 'inventory.issue_on_receipt_retired', entity: 'InventoryItem', entityId: list[0]!.id,
      userId: null, userEmail: 'system', tenantId: tenantId ?? undefined,
      before: { issueOnReceipt: true }, after: { issueOnReceipt: false },
      metadata: { count: list.length, items: list.slice(0, 500).map((i) => ({ id: i.id, name: i.name })) },
    }).catch((err: Error) => console.warn('[issue-on-receipt] audit failed:', err.message))
  }
  return { companies: byCompany.size, items }
}
