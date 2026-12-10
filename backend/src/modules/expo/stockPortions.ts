// "Stock supports N" beside expo's par stock (owner, 2026-12-10: "Im good with A … Servd has a number and expo will do
// daily weight audit pre service and verify that number").
//
// For each dish: what ONE plate takes out of stock — the very explosion a sale uses (lib/recipeCost.ts
// consumptionPerLine at the brand's cooking site: a prep item where that site has made it, else its raw ingredients) —
// against what the site holds for the brand (its own lots, then the shared ones, as a sale draws). The smallest
// "on hand ÷ per plate" is how many plates the stock supports; `limitedBy` names that item.
//
// A CHECK only: it never limits the till, never moves expo's counter, never writes anything. Left out of the sum, as
// a sale leaves them out: "Not a stock item" (water), issued-on-receipt and non-food items, and packaging. A dish with
// no approved plate recipe, or whose every line is left out, has no figure (null + `stockNote`).

import { prisma } from '../../lib/prisma.js'
import { consumptionPerLine } from '../../lib/recipeCost.js'
import { siteOnHandMany } from '../../lib/stockLedger.js'
import { stockSiteOf } from '../../lib/stockSite.js'
import { isNonFoodCategory } from '../../lib/inventoryClass.js'

export interface StockSupport {
  /** Whole plates the site's stock supports; null = no figure (see note). */
  stockSupports: number | null
  /** The item that runs out first. */
  limitedBy: string | null
  stockNote: 'no_recipe' | 'not_tracked' | null
}

const EPS = 1e-9

export async function stockSupportsFor(a: { tenantId: string; conceptId: string; menuItemIds: string[] }): Promise<Map<string, StockSupport>> {
  const out = new Map<string, StockSupport>()
  if (a.menuItemIds.length === 0) return out
  const approved = new Set((await prisma.recipe.findMany({
    where: { menuItemId: { in: a.menuItemIds }, status: 'production', kind: { not: 'modifier' } },
    select: { menuItemId: true },
  })).map((r) => r.menuItemId!))
  for (const id of a.menuItemIds) if (!approved.has(id)) out.set(id, { stockSupports: null, limitedBy: null, stockNote: 'no_recipe' })
  const ids = a.menuItemIds.filter((id) => approved.has(id))
  if (ids.length === 0) return out

  const site = await stockSiteOf(prisma, { orderLocationId: null, conceptId: a.conceptId, tenantId: a.tenantId })
  const per = await consumptionPerLine(
    ids.map((menuItemId) => ({ menuItemId, quantity: 1 })), prisma,
    { tenantId: a.tenantId, fulfilmentType: 'dine_in', serviceVessel: 'plate', prepStockAt: { siteId: site }, createMissingItems: false },
  )
  const itemIds = [...new Set(per.flatMap((p) => [...p.need.keys()]))]
  const items = itemIds.length === 0 ? [] : await prisma.inventoryItem.findMany({
    where: { id: { in: itemIds }, tenantId: a.tenantId },
    select: { id: true, name: true, category: true, issueOnReceipt: true, notStocked: true },
  })
  const tracked = new Map(items.filter((i) => !i.notStocked && !i.issueOnReceipt && !isNonFoodCategory(i.category)).map((i) => [i.id, i]))
  const onHand = await siteOnHandMany(prisma, [...tracked.keys()], site, { conceptId: a.conceptId, shared: true })

  for (const p of per) {
    const id = p.line.menuItemId!
    let best: { n: number; name: string } | null = null
    for (const [itemId, need] of p.need) {
      const item = tracked.get(itemId)
      if (!item || !(need.qty > EPS)) continue
      const n = Math.max(0, Math.floor((onHand.get(itemId) ?? 0) / need.qty + EPS))
      if (!best || n < best.n) best = { n, name: item.name }
    }
    out.set(id, best ? { stockSupports: best.n, limitedBy: best.name, stockNote: null } : { stockSupports: null, limitedBy: null, stockNote: 'not_tracked' })
  }
  return out
}
