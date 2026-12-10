// Fixed assets through a PO (owner, 2026-12-10: "Build route for fixed assets through PO" — "to log asset thru PO").
//
// NO new asset engine. Two existing ones, joined:
//   1. The receipt's "stock or expense" pick (receiving.ts): the requester marks a received line EQUIPMENT and
//      picks its asset class. The line is received like an expensed line, but to the holding account 1345
//      "Equipment received — to capitalise" (Dr 1345 / Cr 2015) — never stock, never an expense.
//   2. "Add existing asset … from the chart of accounts" (fixedAssets, owner 2026-10-31): at the CEO's GRN approval
//      each such line raises an add_existing request from account 1345 (Dr class cost / Cr 1345). The approver is
//      the CEO, so it applies at once: the asset is on the register and depreciates from the received day.
// The supplier bill (Dr 2015 / Cr 2010) and its payment are the PO's own, unchanged.
//
// Rules: the class is an active, NON-pooled class of the PO's company (smallwares are pooled per outlet — Quick buy);
// the outlet is the line's, else the receipt's. A line whose request cannot be raised (closed month, no outlet for
// shared equipment…) stays on 1345 and is reported — finance raises it from Fixed assets → Add existing asset →
// "From the chart of accounts" → 1345. Finance moving the line to an expense account at its GRN check clears the
// asset mark (poWorkflow.ts setGrnLineExpense). Tests: tests/poApprovalChain.test.ts.
import type { FastifyRequest } from 'fastify'
import { prisma } from '../../lib/prisma.js'
import { AppError } from '../../lib/errors.js'
import { ACCT } from '../accounting/journal.js'
import { toCents } from '../../lib/money.js'
import { fmtPktDate } from '../accounting/dates.js'
import { raiseRequest } from '../fixedAssets/requests.js'
import { flagException } from '../../lib/exceptions.js'

export const ASSET_HOLDING_CODE = ACCT.EQUIPMENT_TO_CAPITALISE

/** The classes a PO line may be received as: active, not pooled, of the PO's company. */
export async function poAssetClasses(tenantId: string) {
  return prisma.fixedAssetClass.findMany({
    where: { tenantId, isActive: true, pooled: false },
    select: { id: true, key: true, label: true, defaultLifeMonths: true }, orderBy: [{ sortOrder: 'asc' }, { label: 'asc' }],
  })
}

/** Check the asset picks of a confirm-receipt body; returns the class per PO line. */
export async function checkAssetPicks(tenantId: string, lines: Array<{ poLineId: string; assetClassId?: string | null; assetLocationId?: string | null; expenseAccountCode?: string | null }>) {
  const picks = lines.filter((l) => l.assetClassId)
  for (const l of lines) {
    if (!l.assetClassId && l.expenseAccountCode === ASSET_HOLDING_CODE) {
      throw new AppError('ASSET_CLASS_REQUIRED', 'Pick the asset class for an equipment line', 422)
    }
  }
  if (picks.length === 0) return
  const classes = new Map((await poAssetClasses(tenantId)).map((c) => [c.id, c]))
  const locIds = [...new Set(picks.map((l) => l.assetLocationId).filter((x): x is string => !!x))]
  const locs = locIds.length ? await prisma.location.findMany({ where: { id: { in: locIds }, tenantId }, select: { id: true } }) : []
  for (const l of picks) {
    if (!classes.has(l.assetClassId!)) throw new AppError('ASSET_CLASS_NOT_IN_COMPANY', 'That asset class is not one of this company\'s classes (smallwares are bought through Quick buy)', 422)
    if (l.assetLocationId && !locs.some((x) => x.id === l.assetLocationId)) throw new AppError('LOCATION_NOT_IN_COMPANY', 'That outlet is not one of this company\'s outlets', 422)
  }
}

/** After the receipt is saved: stamp the asset picks on its lines. */
export async function stampAssetPicks(grnId: string, lines: Array<{ poLineId: string; assetClassId?: string | null; assetLocationId?: string | null }>) {
  for (const l of lines.filter((x) => x.assetClassId)) {
    await prisma.goodsReceiptLine.updateMany({
      where: { receiptId: grnId, poLineId: l.poLineId, expenseAccountCode: ASSET_HOLDING_CODE },
      data: { assetClassId: l.assetClassId!, assetLocationId: l.assetLocationId ?? null },
    })
  }
}

/**
 * The CEO approved the GRN: raise the register request of each equipment line. Never throws — the GRN's approval
 * already stands; a line that could not be raised is returned with the reason and stays on 1345.
 */
export async function raiseGrnAssets(req: FastifyRequest, grnId: string): Promise<Array<{ lineId: string; name: string; ok: boolean; applied?: boolean; requestId?: string; error?: string }>> {
  const g = await prisma.goodsReceipt.findUnique({
    where: { id: grnId },
    select: { id: true, tenantId: true, grnNumber: true, receivedAt: true, locationId: true, conceptId: true,
      lines: { where: { assetClassId: { not: null }, expenseAccountCode: ASSET_HOLDING_CODE, assetRequestId: null } } },
  })
  if (!g || !g.tenantId || g.lines.length === 0) return []
  // What the receipt really put on 1345 (its live entry), shared over the lines by their value.
  const entry = await prisma.journalEntry.findFirst({
    where: { tenantId: g.tenantId, reference: `procurement.receipt:${g.id}` },
    select: { lines: { where: { type: 'debit', account: { code: ASSET_HOLDING_CODE } }, select: { amountCents: true } } },
  })
  const held = (entry?.lines ?? []).reduce((t, l) => t + toCents(l.amountCents), 0)
  const all = await prisma.goodsReceiptLine.findMany({ where: { receiptId: g.id, expenseAccountCode: ASSET_HOLDING_CODE }, select: { id: true, receivedQty: true, lotUnitCostCents: true, poUnitCostCents: true } })
  const valueOf = (l: { receivedQty: number; lotUnitCostCents: number | null; poUnitCostCents: number | null }) => Math.round(l.receivedQty * (l.lotUnitCostCents ?? l.poUnitCostCents ?? 0))
  const sum = all.reduce((t, l) => t + valueOf(l), 0)
  const classes = new Map((await prisma.fixedAssetClass.findMany({ where: { tenantId: g.tenantId } })).map((c) => [c.id, c]))
  const out: Awaited<ReturnType<typeof raiseGrnAssets>> = []
  for (const l of g.lines) {
    const name = l.description.slice(0, 120)
    try {
      const cls = classes.get(l.assetClassId!)
      if (!cls) throw new AppError('ASSET_CLASS_NOT_IN_COMPANY', 'Its asset class no longer exists', 422)
      // Each line's share of what is held (the last cent stays with the ledger's own figure).
      const own = valueOf(l)
      const valueCents = held > 0 && sum > 0 ? (all.length === 1 ? held : Math.min(held, Math.round(held * own / sum))) : own
      if (valueCents <= 0) throw new AppError('VALUE_REQUIRED', 'Nothing was received on this line', 422)
      const r = await raiseRequest(req, {
        kind: 'add_existing',
        tenantId: g.tenantId,
        memberTenantIds: req.staffUser!.memberTenantIds ?? [],
        reason: `Bought on a purchase order — ${g.grnNumber ?? 'GRN'}: ${name}`,
        payload: {
          source: 'chart_account', counterparty: null, counterpartyTenantId: null, sourceAccountCode: ASSET_HOLDING_CODE,
          classKey: cls.key, name, serial: null, conceptId: g.conceptId ?? null,
          locationId: l.assetLocationId ?? g.locationId ?? null,
          valueCents, inServiceAt: fmtPktDate(g.receivedAt), remainingLifeMonths: cls.defaultLifeMonths ?? 12,
        },
      } as Parameters<typeof raiseRequest>[1])
      const ev = (r.body as { event?: { id?: string } }).event
      if (ev?.id) await prisma.goodsReceiptLine.update({ where: { id: l.id }, data: { assetRequestId: ev.id } })
      out.push({ lineId: l.id, name, ok: true, applied: r.statusCode === 201, requestId: ev?.id })
    } catch (e) {
      out.push({ lineId: l.id, name, ok: false, error: e instanceof Error ? e.message : 'The asset request could not be raised' })
      // Never only logged: the CEO and finance are told what is still on 1345 and why.
      await flagException({
        kind: 'po_asset_not_registered', severity: 'high', tenantId: g.tenantId, conceptId: g.conceptId ?? null,
        title: `Equipment from ${g.grnNumber ?? 'a GRN'} is not on the asset register yet`,
        description: `${name}: ${e instanceof Error ? e.message : 'the request could not be raised'}. It is held on 1345 — add it from Fixed assets → Add existing asset → From the chart of accounts → 1345.`,
        entityType: 'GoodsReceipt', entityId: g.id, actorId: req.staffUser!.id, metadata: { lineId: l.id },
      }).catch(() => null)
    }
  }
  return out
}
