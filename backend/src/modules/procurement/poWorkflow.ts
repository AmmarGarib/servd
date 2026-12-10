// The PO → GRN workflow (owner, 2026-11-05) — REPLACES the buyer → finance → CEO PO chain of 2026-11-03.
//
// "Requester creates a PO … automatically goes to the CEO for approval. Once approved, the PO goes to the designated
// Buyer. If no Buyer is assigned, it goes to the PO creator for purchasing. Buyer buys, uploads the supplier's
// invoice/bill, marks the PO Completed. The completed PO + invoice goes back to the original Requester to confirm the
// items were received. On confirmation the system generates a GRN linked to the PO and the supplier invoice. GRN goes
// to Finance to verify … After Finance, the GRN goes to the CEO for final approval. Once the CEO approves the GRN, it
// goes back to Finance for payment of the supplier balance." Every stage routes to its person; no stage is skipped;
// a rejection returns to the previous stage with mandatory remarks (≥ 10 characters); every step is logged on the
// PO's activity log (GRN steps carry grnId).
//
//   PO   draft ──submit──▶ pending_approval ──CEO approves (service.ts approvePo: names the buyer, cash voucher)──▶
//        approved | sent | partial  (the BUYER's stage: buyerUserId)
//          ──buyer completes (completePo: invoice no. + date + ≥1 invoice file, real supplier, optional actual rates)──▶
//        completed  (the REQUESTER's stage: createdBy)
//          ──requester confirms (confirmReceipt → receiving.ts receiveGoods {confirmation})──▶ received | partial
//            (a partial PO is back with the buyer for the rest — a second GRN)
//          ──requester: "Not received" (rejectReceipt, note)──▶ back to the buyer's stage
//
//   GRN  (GoodsReceipt.grnNumber, made by the confirmation: Dr 12x0 / Cr 2015 GRNI — 'procurement.receipt:<id>')
//        finance_review ──finance passes (role finance + accounting; also its own PO — the CEO approves next)──▶ ceo_review
//        ceo_review ──CEO approves (approveGrn)──▶ approved: the supplier BILL is created in the same transaction
//            through procurement's bill engine (prepareBill + insertBillTx + afterBillCreated): number = the invoice
//            number, date = the invoice date, due = date + the supplier's terms, a line per GRN receipt line at the PO
//            line's CURRENT rate ('supplier.bill:<id>' Dr 2015 / Cr 2010; a price differing from the receipt is the
//            bill engine's GRNI match + lot reprice). Never a direct 2010 journal.
//        finance_review | ceo_review ──return (note)──▶ buyer_fix ──buyer resubmits (invoice / rates corrected)──▶
//            finance_review
//   Pay: a PO the CEO approved with cash (payByCash) is paid from the buyer's petty-cash box (POST
//        /trustops/petty-cash/movements {type 'spend', supplierBillId}); a credit PO by finance through Supplier
//        payments. No new payment engine.
//
// Company: a PO is its supplier's company's (scope.ts); a GRN carries tenantId. The routes scope every id first
// (foreign → 404); these functions check WHO (the buyer, the requester) and claim the status.

import type { Prisma } from '@prisma/client'
import { prisma, serviceClient } from '../../lib/prisma.js'
import { AppError, ForbiddenError, NotFoundError } from '../../lib/errors.js'
import { assertInt4Fits, assertMoneyFits, fmtPkrCents, toCents } from '../../lib/money.js'
import { ensureFifoReady } from '../../lib/stockLedger.js'
import { queueStaffNotify, notifyStaffMany, type NotifyInput } from '../../lib/staffNotify.js'
import { effectiveModulesForUser } from '../../lib/moduleAccess.js'
import { fmtPktDate } from '../accounting/dates.js'
import { lineValueCents } from './poUnits.js'
import { isAuthorityKey, type AuthorityKey } from '../accounting/taxAuthorities.js'
import { CASH_PURCHASE_SUPPLIER_KIND, receiveGoods } from './receiving.js'
import { prepareBill, insertBillTx, afterBillCreated, supplierNotChosenError } from './service.js'
import { bulkUnitOf } from '../../lib/units.js'

type Tx = Prisma.TransactionClient

/** The buyer's stage: approved by the CEO, maybe sent, maybe part-received. */
export const BUYER_STAGE = ['approved', 'sent', 'partial'] as const
export const GRN_STATUSES = ['finance_review', 'buyer_fix', 'ceo_review', 'approved'] as const
export type GrnStatus = typeof GRN_STATUSES[number]

export const PO_FILE_OWNER = 'purchase_order'
const RECORD_FILE_KIND = 'record_file'

export const NOTE_MIN = 10
export function assertNote(note: string | null | undefined, what = 'Say why'): string {
  const n = (note ?? '').trim()
  if (n.length < NOTE_MIN) throw new AppError('NOTE_REQUIRED', `${what} (at least ${NOTE_MIN} characters)`, 422)
  return n.slice(0, 500)
}

export interface Actor { id: string; role: string }
const isCeo = (a: Actor) => a.role === 'admin'

/** A rate the buyer actually paid, per the unit the line was ordered in (poUnits.ts). */
/** quantity (owner, 2026-11-11: "how he can edit/revise amounts/quantities/rates") = what the buyer really bought,
 *  in the line's order unit — only when completing (never below what has already been received). */
export interface LineRate {
  poLineId: string; rateCents?: number | null; quantity?: number | null
  /** The whole amount paid for the line (owner, 2026-11-11: "put amount as whole not per gram, it should calculate per
   *  gram amount on auto") — wins over rateCents; the rate is worked out from it. A gram / ml line is then kept per kg /
   *  litre, so the line's value is the amount exactly (a per-gram rate in whole paisa cannot be). */
  amountCents?: number | null
}

const YMD = /^\d{4}-\d{2}-\d{2}$/
function invoiceDateOf(s: string): Date {
  if (!YMD.test(s)) throw new AppError('INVALID_DATE', 'The invoice date is YYYY-MM-DD', 422)
  const d = new Date(`${s}T00:00:00.000Z`)
  if (Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== s) throw new AppError('INVALID_DATE', 'The invoice date is not a date', 422)
  if (s > fmtPktDate(new Date())) throw new AppError('INVOICE_DATE_IN_FUTURE', 'The invoice date cannot be after today', 422)
  return d
}
/** The invoice's sales tax: whole paisa, zero or more (null = none entered). */
function invoiceTaxOf(v: number | null | undefined): number | null {
  if (v == null) return null
  if (!Number.isInteger(v) || v < 0) throw new AppError('INVALID_AMOUNT', 'The sales tax must be whole paisa, zero or more', 400)
  assertMoneyFits(v, "The invoice's sales tax")
  return v
}

/** Who may give the invoice's sales tax: finance and the CEO — never the buyer (owner, 2026-12-08). */
const mayGiveTax = (a: Actor) => a.role === 'admin' || a.role === 'finance'
function invoiceNumberOf(s: string): string {
  const n = s.trim()
  if (!n) throw new AppError('INVOICE_NUMBER_REQUIRED', "Enter the supplier's invoice number", 422)
  if (n.length > 100) throw new AppError('INVOICE_NUMBER_TOO_LONG', 'The invoice number is at most 100 characters', 422)
  return n
}

/** Lock the PO row and read it (with its lines and supplier). */
async function lockPoTx(tx: Tx, poId: string) {
  await tx.$queryRaw`SELECT id FROM purchase_orders WHERE id = ${poId} FOR UPDATE`
  const po = await tx.purchaseOrder.findUnique({
    where: { id: poId },
    include: { lines: true, supplier: { select: { id: true, name: true, tenantId: true, systemKind: true, paymentTermsDays: true } } },
  })
  if (!po) throw new NotFoundError('PurchaseOrder', poId)
  return po
}

/**
 * The buyer's actual rates (per each line's order unit): the line's stored costs and the PO total are recomputed;
 * returns what changed (old → new) for the activity log. 422 LINE_NOT_ON_PO / AMOUNT_TOO_LARGE.
 */
async function applyLineRatesTx(tx: Tx, po: { id: string; lines: Array<{ id: string; inventoryItemId: string; quantityOrdered: number; quantityReceived: number; unitCostCents: number; orderUnit: string | null; orderUnitFactor: number; orderUnitCostCents: number | null }> }, rates: readonly LineRate[] | undefined, opts: { allowQuantity?: boolean } = {}) {
  const changes: Array<{ poLineId: string; fromRateCents: number; toRateCents: number; unit: string | null; fromUnit?: string | null; toUnit?: string | null; amountCents?: number; fromQuantity?: number; toQuantity?: number }> = []
  if (!rates || rates.length === 0) return changes
  const seen = new Set<string>()
  const lines = po.lines.map((l) => ({ ...l }))
  for (const r of rates) {
    if (seen.has(r.poLineId)) throw new AppError('DUPLICATE_LINE', 'A PO line appears twice', 400)
    seen.add(r.poLineId)
    const l = lines.find((x) => x.id === r.poLineId)
    if (!l) throw new AppError('LINE_NOT_ON_PO', 'That line is not on this purchase order', 422)
    if (r.amountCents == null && (r.rateCents == null || !Number.isInteger(r.rateCents) || r.rateCents < 0)) throw new AppError('INVALID_AMOUNT', 'A rate is whole paisa, zero or more', 400)
    if (r.amountCents != null && (!Number.isInteger(r.amountCents) || r.amountCents < 0)) throw new AppError('INVALID_AMOUNT', 'An amount is whole paisa, zero or more', 400)
    if (r.rateCents != null) assertInt4Fits(r.rateCents, 'The rate')
    if (r.amountCents != null) assertMoneyFits(r.amountCents, 'The amount')
    const ordered = l.orderUnitCostCents != null && l.orderUnitFactor > 0
    const factor = ordered ? l.orderUnitFactor : 1
    const from = ordered ? l.orderUnitCostCents! : l.unitCostCents
    const fromQty = Math.round((l.quantityOrdered / factor) * 1e6) / 1e6
    let toQty = fromQty
    if (r.quantity != null) {
      if (!opts.allowQuantity) throw new AppError('QUANTITY_NOT_EDITABLE', 'The quantity is changed only when the PO is marked completed', 422)
      if (!Number.isFinite(r.quantity) || r.quantity <= 0) throw new AppError('INVALID_QUANTITY', 'A quantity bought is more than zero', 400)
      toQty = Math.round(r.quantity * 1e6) / 1e6
      if (toQty * factor + 1e-9 < l.quantityReceived) {
        throw new AppError('QUANTITY_BELOW_RECEIVED', `${l.quantityReceived / factor} ${l.orderUnit ?? ''} of this line has already been received — the quantity cannot be lower`.replace('  ', ' '), 422)
      }
    }
    const qtyChanged = Math.abs(toQty - fromQty) > 1e-9
    if (qtyChanged) l.quantityOrdered = Math.round(toQty * factor * 1e6) / 1e6
    const fromUnit = ordered ? l.orderUnit : (await tx.inventoryItem.findUnique({ where: { id: l.inventoryItemId }, select: { unit: true } }))?.unit ?? null
    let unitChanged = false
    let toRate: number
    if (r.amountCents != null) {
      // From the whole amount: a gram / ml line moves to kg / litre (1,000 of the unit), so quantity × rate = amount.
      const big = bulkUnitOf(fromUnit)
      const newFactor = big ? factor * 1000 : factor
      const qtyNew = l.quantityOrdered / newFactor
      if (!(qtyNew > 0)) throw new AppError('INVALID_QUANTITY', 'A quantity bought is more than zero', 400)
      toRate = Math.round(r.amountCents / qtyNew)
      assertInt4Fits(toRate, 'The rate')
      if (big || ordered) {
        unitChanged = !!big
        l.orderUnit = big ?? l.orderUnit
        l.orderUnitFactor = newFactor
        l.orderUnitCostCents = toRate
        l.unitCostCents = Math.round(toRate / newFactor)
      } else {
        l.unitCostCents = toRate
      }
    } else {
      toRate = r.rateCents!
      if (from === toRate && !qtyChanged) continue
      if (ordered) {
        l.orderUnitCostCents = toRate
        l.unitCostCents = Math.round(toRate / l.orderUnitFactor)
      } else {
        l.unitCostCents = toRate
      }
    }
    if (!unitChanged && from === toRate && !qtyChanged) continue
    assertInt4Fits(l.unitCostCents, 'The unit cost')
    assertMoneyFits(lineValueCents(l), 'The line (quantity × rate)')
    // The whole before / after (quantity, unit, rate) — the GRN shows "Approved → Bought" from the first change.
    const toUnitShown = l.orderUnitCostCents != null ? l.orderUnit : fromUnit
    const toQtyShown = Math.round((l.quantityOrdered / (l.orderUnitCostCents != null ? l.orderUnitFactor : 1)) * 1e6) / 1e6
    changes.push({
      poLineId: l.id, fromRateCents: from, toRateCents: toRate, unit: l.orderUnitCostCents != null ? l.orderUnit : null,
      fromUnit, toUnit: toUnitShown, fromQuantity: fromQty, toQuantity: toQtyShown,
      ...(r.amountCents != null ? { amountCents: r.amountCents } : {}),
    })
    await tx.purchaseOrderLine.update({
      where: { id: l.id },
      data: {
        unitCostCents: l.unitCostCents,
        ...(l.orderUnitCostCents != null ? { orderUnitCostCents: l.orderUnitCostCents, orderUnit: l.orderUnit, orderUnitFactor: l.orderUnitFactor } : {}),
        ...(qtyChanged ? { quantityOrdered: l.quantityOrdered } : {}),
      },
    })
  }
  if (changes.length > 0) {
    const total = lines.reduce((s, l) => s + lineValueCents(l), 0)
    assertMoneyFits(total, "This purchase order's total")
    await tx.purchaseOrder.update({ where: { id: po.id }, data: { totalCents: total } })
  }
  return changes
}

// ─── Buyer ───────────────────────────────────────────────────────────────────

/** The CEO hands an approved PO to another buyer (an active login of its company). Logged. */
export async function setPoBuyer(poId: string, actor: Actor, buyerUserId: string) {
  if (!isCeo(actor)) throw new ForbiddenError('Only the CEO assigns the buyer of a PO')
  const po0 = await prisma.purchaseOrder.findUnique({ where: { id: poId }, select: { supplier: { select: { tenantId: true } } } })
  if (!po0) throw new NotFoundError('PurchaseOrder', poId)
  const tenantId = po0.supplier.tenantId
  if (!tenantId) throw new AppError('SUPPLIER_HAS_NO_COMPANY', 'Assign this supplier to a company first', 422)
  const u = await prisma.user.findFirst({
    where: { id: buyerUserId, deletedAt: null, isActive: true, OR: [{ tenantId }, { tenantMemberships: { some: { tenantId } } }] },
    select: { id: true, name: true },
  })
  if (!u) throw new AppError('BUYER_NOT_IN_COMPANY', "The buyer must be an active login of this PO's company", 422)
  const r = await prisma.$transaction(async (tx) => {
    const po = await lockPoTx(tx, poId)
    if (!(BUYER_STAGE as readonly string[]).includes(po.status)) {
      throw new AppError('INVALID_STATE', `This PO is ${po.status.replace(/_/g, ' ')} — the buyer is changed only while it is being bought`, 409)
    }
    if (po.buyerUserId === u.id) return { id: poId, buyerUserId: u.id, from: po.buyerUserId, tenantId, changed: false }
    await tx.purchaseOrder.update({ where: { id: poId }, data: { buyerUserId: u.id, buyerAssignedAt: new Date() } })
    await tx.poActivityLog.create({ data: { purchaseOrderId: poId, userId: actor.id, action: 'buyer_assigned', details: { from: po.buyerUserId, to: u.id, toName: u.name } } })
    return { id: poId, buyerUserId: u.id, from: po.buyerUserId, tenantId, changed: true }
  })
  if (r.changed) poTaskNotice('to_buy', poId, actor.id)
  return r
}

/** The invoice files attached since the PO's last GRN (the evidence of THIS purchase). */
async function invoiceFilesSince(poId: string, tenantId: string, since: Date | null): Promise<number> {
  return prisma.cashVoucherAttachment.count({
    where: { kind: RECORD_FILE_KIND, ownerType: PO_FILE_OWNER, ownerId: poId, tenantId, ...(since ? { createdAt: { gt: since } } : {}) },
  })
}

/** taxCents = the sales tax on the supplier's invoice (owner, 2026-11-05), taxAuthority = who charged it (null = the
 *  supplier's usual one); both go onto the GRN and the bill. */
export interface CompleteInput { invoiceNumber: string; invoiceDate: string; taxCents?: number | null; taxAuthority?: AuthorityKey | null; lines?: LineRate[]; note?: string | null }

/**
 * The buyer bought it (owner: "Buyer buys, uploads the supplier's invoice/bill, marks the PO Completed"): approved |
 * sent | partial → completed. Only the PO's buyer (or the CEO); the real supplier chosen (422 PO_SUPPLIER_NOT_CHOSEN);
 * at least one invoice file attached to the PO since its last GRN (422 INVOICE_REQUIRED); invoice no. + date (not
 * after today). Optional actual rates per line (the originals are logged). Claimed under the PO lock (409).
 */
export async function completePo(poId: string, actor: Actor, input: CompleteInput) {
  const invoiceNumber = invoiceNumberOf(input.invoiceNumber)
  const invoiceDate = invoiceDateOf(input.invoiceDate)
  // The buyer gives the invoice number and date only (owner, 2026-12-08: an invoice NUMBER typed into the sales-tax
  // box was paid back as tax — "block sales tax option … finance will put sales tax amount"). Finance enters the tax
  // at its GRN check (setGrnTax); only the CEO's / a finance login's own completion may carry one.
  const taxCents = mayGiveTax(actor) ? invoiceTaxOf(input.taxCents) : (invoiceTaxOf(input.taxCents), null)
  const taxAuthority = mayGiveTax(actor) ? (input.taxAuthority ?? null) : null
  const head = await prisma.purchaseOrder.findUnique({
    where: { id: poId },
    select: { status: true, grnWorkflow: true, buyerUserId: true, supplier: { select: { tenantId: true, systemKind: true } } },
  })
  if (!head) throw new NotFoundError('PurchaseOrder', poId)
  if (!head.grnWorkflow) throw new AppError('INVALID_STATE', 'This PO was approved before the purchase workflow — receive it at the dock', 409)
  if (!isCeo(actor) && head.buyerUserId !== actor.id) throw new AppError('PO_NOT_YOUR_TASK', 'Only the buyer of this PO (or the CEO) marks it completed', 403)
  if (!(BUYER_STAGE as readonly string[]).includes(head.status)) {
    throw new AppError('INVALID_STATE', `This PO is ${head.status.replace(/_/g, ' ')} — only a PO being bought is completed`, 409)
  }
  if (head.supplier.systemKind === CASH_PURCHASE_SUPPLIER_KIND) throw supplierNotChosenError('completed')
  const tenantId = head.supplier.tenantId!
  const lastGrn = await prisma.goodsReceipt.findFirst({ where: { poId, grnNumber: { not: null }, NOT: { grnStatus: 'undone' } }, orderBy: { receivedAt: 'desc' }, select: { receivedAt: true } })
  if ((await invoiceFilesSince(poId, tenantId, lastGrn?.receivedAt ?? null)) === 0) {
    throw new AppError('INVOICE_REQUIRED', "Attach the supplier's invoice / bill to the PO first", 422)
  }
  const now = new Date()
  const r = await prisma.$transaction(async (tx) => {
    const po = await lockPoTx(tx, poId)
    if (!(BUYER_STAGE as readonly string[]).includes(po.status)) throw new AppError('INVALID_STATE', 'This PO changed meanwhile — reload it', 409)
    if (!isCeo(actor) && po.buyerUserId !== actor.id) throw new AppError('PO_NOT_YOUR_TASK', 'Only the buyer of this PO (or the CEO) marks it completed', 403)
    if (po.supplier.systemKind === CASH_PURCHASE_SUPPLIER_KIND) throw supplierNotChosenError('completed')
    const changes = await applyLineRatesTx(tx, po, input.lines, { allowQuantity: true })
    await tx.purchaseOrder.update({
      where: { id: poId },
      data: { status: 'completed', invoiceNumber, invoiceDate, invoiceTaxCents: taxCents, invoiceTaxAuthority: taxAuthority, completedById: actor.id, completedAt: now, receiptReturnNote: null },
    })
    await tx.poActivityLog.create({
      data: {
        purchaseOrderId: poId, userId: actor.id, action: 'completed',
        details: { from: po.status, to: 'completed', invoiceNumber, invoiceDate: input.invoiceDate, taxCents, taxAuthority, ...(changes.length ? { rateChanges: changes } : {}), ...(input.note?.trim() ? { note: input.note.trim().slice(0, 500) } : {}) } as Prisma.InputJsonValue,
      },
    })
    // The PO's unpaid cash voucher follows what was really bought (owner, 2026-11-18; poCashSync.ts).
    const { syncPoCashVoucherTx } = await import('./poCashSync.js')
    const voucherSync = await syncPoCashVoucherTx(tx, poId, actor.id)
    return { id: poId, status: 'completed', from: po.status, invoiceNumber, rateChanges: changes, tenantId, voucherSync }
  })
  poTaskNotice('to_confirm', poId, actor.id)
  await (await import('./poCashSync.js')).afterPoTotalChanged(poId, actor.id)
  return r
}

// ─── Requester ───────────────────────────────────────────────────────────────

export interface ConfirmInput {
  lines: Array<{ poLineId: string; quantityReceived: number; useBy?: string | null; notes?: string | null; expenseAccountCode?: string | null }>
  locationId?: string | null
  notes?: string | null
}

/**
 * The requester confirms what arrived (owner: "YES the requester confirms receipt") of a completed PO: the
 * existing receiving engine (receiving.ts receiveGoods with `confirmation`) writes the receipt, the lots, the PO line
 * quantities and Dr 12x0 / Cr 2015 GRNI, and makes it a GRN (finance_review). PO → received | partial (partial goes
 * back to the buyer for the rest). Only the PO's raiser (or the CEO).
 */
export async function confirmReceipt(poId: string, actor: Actor, input: ConfirmInput) {
  const po = await prisma.purchaseOrder.findUnique({
    where: { id: poId },
    select: { status: true, grnWorkflow: true, createdBy: true, invoiceNumber: true, invoiceDate: true, invoiceTaxCents: true, invoiceTaxAuthority: true },
  })
  if (!po) throw new NotFoundError('PurchaseOrder', poId)
  if (!po.grnWorkflow) throw new AppError('INVALID_STATE', 'This PO was approved before the purchase workflow — receive it at the dock', 409)
  if (!isCeo(actor) && po.createdBy !== actor.id) throw new AppError('PO_NOT_YOUR_TASK', 'Only whoever raised this PO (or the CEO) confirms its receipt', 403)
  if (po.status !== 'completed' || !po.invoiceNumber || !po.invoiceDate) {
    throw new AppError('PO_NOT_COMPLETED', `This PO is ${po.status.replace(/_/g, ' ')} — the buyer has not marked it completed`, 409)
  }
  const result = await receiveGoods({
    actor, poId, locationId: input.locationId ?? null, notes: input.notes ?? null,
    lines: input.lines.map((l) => ({ poLineId: l.poLineId, quantityReceived: l.quantityReceived, useBy: l.useBy ?? null, notes: l.notes ?? null, expenseAccountCode: l.expenseAccountCode ?? null })),
    confirmation: { invoiceNumber: po.invoiceNumber, invoiceDate: po.invoiceDate, invoiceTaxCents: po.invoiceTaxCents == null ? null : toCents(po.invoiceTaxCents), invoiceTaxAuthority: po.invoiceTaxAuthority },
  })
  const grn = await prisma.goodsReceipt.findUniqueOrThrow({ where: { id: result.receipt.id }, select: { id: true, grnNumber: true, grnStatus: true, tenantId: true } })
  const { approvalWaiting } = await import('../approvals/notify.js')
  approvalWaiting('grn_finance', grn.id, { round: `finance_review:r0:${grn.id}`, actorId: actor.id })
  return { id: poId, status: result.poStatus, grn, flagged: result.flagged }
}

/**
 * The requester says it did not arrive as completed (owner: "a rejection at any stage returns to the relevant
 * previous stage with MANDATORY remarks"): completed → back to the buyer (partial when something already came, else
 * sent / approved), the note kept on the PO and logged; the buyer is told.
 */
export async function rejectReceipt(poId: string, actor: Actor, noteIn: string) {
  const note = assertNote(noteIn, 'Say what did not arrive or is wrong')
  const head = await prisma.purchaseOrder.findUnique({ where: { id: poId }, select: { createdBy: true, grnWorkflow: true } })
  if (!head) throw new NotFoundError('PurchaseOrder', poId)
  if (!head.grnWorkflow) throw new AppError('INVALID_STATE', 'This PO is not in the purchase workflow', 409)
  if (!isCeo(actor) && head.createdBy !== actor.id) throw new AppError('PO_NOT_YOUR_TASK', 'Only whoever raised this PO (or the CEO) sends it back', 403)
  const r = await prisma.$transaction(async (tx) => {
    const po = await lockPoTx(tx, poId)
    if (po.status !== 'completed') throw new AppError('PO_NOT_COMPLETED', `This PO is ${po.status.replace(/_/g, ' ')} — nothing to send back`, 409)
    const back = po.lines.some((l) => l.quantityReceived > 0) ? 'partial' : po.sentAt ? 'sent' : 'approved'
    await tx.purchaseOrder.update({
      where: { id: poId },
      data: { status: back, receiptReturnNote: note, receiptReturnedById: actor.id, receiptReturnedAt: new Date() },
    })
    await tx.poActivityLog.create({ data: { purchaseOrderId: poId, userId: actor.id, action: 'receipt_rejected', details: { from: 'completed', to: back, note } } })
    return { id: poId, status: back, from: 'completed' }
  })
  poTaskNotice('to_buy', poId, actor.id, note)
  return r
}

// ─── GRN ─────────────────────────────────────────────────────────────────────

async function lockGrnTx(tx: Tx, grnId: string) {
  await tx.$queryRaw`SELECT id FROM goods_receipts WHERE id = ${grnId} FOR UPDATE`
  const g = await tx.goodsReceipt.findUnique({ where: { id: grnId } })
  if (!g || !g.grnNumber || !g.poId) throw new NotFoundError('GoodsReceipt', grnId)
  return g as typeof g & { poId: string; grnNumber: string }
}

const logGrnTx = (tx: Tx, poId: string, userId: string, action: string, details: Record<string, unknown>) =>
  tx.poActivityLog.create({ data: { purchaseOrderId: poId, userId, action, details: details as Prisma.InputJsonValue } })

/** Finance verified the GRN (the route proved the right): finance_review → ceo_review. */
export async function grnFinancePass(grnId: string, actor: Actor, note?: string | null) {
  const now = new Date()
  const r = await prisma.$transaction(async (tx) => {
    const g = await lockGrnTx(tx, grnId)
    if (g.grnStatus !== 'finance_review') throw new AppError('INVALID_STATE', `This GRN is ${String(g.grnStatus).replace(/_/g, ' ')} — not waiting for finance`, 409)
    // No sales tax entered = the invoice carries none (owner, 2026-12-09: "keep 0 sales tax as default and should not
    // block verification"). Finance types a figure only when the invoice has one.
    await tx.goodsReceipt.update({ where: { id: grnId }, data: { grnStatus: 'ceo_review', financeCheckedById: actor.id, financeCheckedAt: now, ...(g.invoiceTaxCents == null ? { invoiceTaxCents: 0 } : {}) } })
    await logGrnTx(tx, g.poId, actor.id, 'grn_finance_checked', { grnId, grnNumber: g.grnNumber, from: 'finance_review', to: 'ceo_review', ...(note?.trim() ? { note: note.trim().slice(0, 500) } : {}) })
    return { id: grnId, grnStatus: 'ceo_review' as const, returnCount: g.returnCount, tenantId: g.tenantId }
  })
  const { approvalWaiting } = await import('../approvals/notify.js')
  approvalWaiting('grn', grnId, { round: `ceo_review:r${r.returnCount}:${now.toISOString()}`, actorId: actor.id })
  return r
}

/**
 * Finance (at finance_review) or the CEO (at ceo_review, or overriding finance) returns the GRN to the buyer with a
 * note: → buyer_fix (the buyer corrects the invoice number / date / rates / files and resubmits).
 */
export async function grnReturn(grnId: string, actor: Actor, noteIn: string, expected: 'finance_review' | 'ceo_review') {
  const note = assertNote(noteIn, 'Say what the buyer must correct')
  const r = await prisma.$transaction(async (tx) => {
    const g = await lockGrnTx(tx, grnId)
    if (g.grnStatus !== expected) throw new AppError('INVALID_STATE', 'This GRN changed meanwhile — reload it', 409)
    await tx.goodsReceipt.update({
      where: { id: grnId },
      data: { grnStatus: 'buyer_fix', returnNote: note, returnedById: actor.id, returnedAt: new Date(), returnCount: { increment: 1 }, financeCheckedById: null, financeCheckedAt: null },
    })
    await logGrnTx(tx, g.poId, actor.id, 'grn_returned', { grnId, grnNumber: g.grnNumber, from: expected, to: 'buyer_fix', note })
    return { id: grnId, grnStatus: 'buyer_fix' as const, from: expected, poId: g.poId }
  })
  poTaskNotice('to_fix', r.poId, actor.id, note, grnId)
  return r
}

/**
 * Pull back (owner, 2026-11-07: "give option to Finance to pull back drafts from CEO's approval box to edit or change
 * details"): finance takes a GRN it passed (ceo_review) back to its own step before the CEO decides — it leaves the
 * CEO's inbox and finance may verify it again or return it to the buyer.
 */
export async function grnPullBack(grnId: string, actor: Actor) {
  return prisma.$transaction(async (tx) => {
    const g = await lockGrnTx(tx, grnId)
    if (g.grnStatus !== 'ceo_review') throw new AppError('INVALID_STATE', `This GRN is ${String(g.grnStatus).replace(/_/g, ' ')} — only one waiting for the CEO can be pulled back`, 409)
    await tx.goodsReceipt.update({ where: { id: grnId }, data: { grnStatus: 'finance_review', financeCheckedById: null, financeCheckedAt: null } })
    await logGrnTx(tx, g.poId, actor.id, 'grn_pulled_back', { grnId, grnNumber: g.grnNumber, from: 'ceo_review', to: 'finance_review' })
    return { id: grnId, grnStatus: 'finance_review' as const }
  })
}

/**
 * Undo a receipt (owner, 2026-11-23: a Flipd PO raised and received in GS Foods — "Yes, build the undo receipt"). A
 * GRN that is NOT yet approved (finance_review | ceo_review | buyer_fix — no supplier bill exists) is taken back as if
 * the delivery had never been confirmed, in ONE transaction through the existing engines:
 *   · every lot its lines opened leaves again (lib/stockLedger.ts undoReceiptLineLotsTx — 409 STOCK_ALREADY_USED when
 *     any of it was sold, used, counted, moved or re-priced);
 *   · the receipt's entries are reversed: 'procurement.receipt:<receiptId>' (Dr 12x0 | expense / Cr 2015), each lot's
 *     'inventory.issue_on_receipt:<lotId>' and each 'procurement.receipt_expense:<lineId>:<n>' correction;
 *   · the PO's lines lose what this GRN received and the PO goes back to the buyer (partial when another receipt
 *     stands, else sent / approved) — from there it may be completed again or CANCELLED and raised in the right company;
 *   · the GRN stays as a record: grnStatus 'undone', its lines at zero received (the quantities are in the log).
 * Never an approved GRN (409 GRN_APPROVED — its bill exists: void the bill / raise a credit note), never one a bill
 * already touches (409 GRN_BILLED). The PO's cash voucher is not touched (void it on its own page). The route proves
 * who (finance holding `accounting`, or the CEO; a member of the GRN's company) and takes a reason ≥10.
 */
export const GRN_UNDOABLE = ['finance_review', 'ceo_review', 'buyer_fix'] as const
export async function undoGrn(grnId: string, actor: Actor, reasonIn: string) {
  const reason = assertNote(reasonIn, 'Say why this receipt is being undone')
  const { undoReceiptLineLotsTx } = await import('../../lib/stockLedger.js')
  const { reverseJournalEntry } = await import('../accounting/journal.js')
  const now = new Date()
  const r = await prisma.$transaction(async (tx) => {
    const head = await tx.goodsReceipt.findUnique({ where: { id: grnId }, select: { poId: true } })
    if (!head?.poId) throw new NotFoundError('GoodsReceipt', grnId)
    // PO first, then the GRN — the order every other step locks in.
    const po = await lockPoTx(tx, head.poId)
    const g = await lockGrnTx(tx, grnId)
    if (g.grnStatus === 'approved') throw new AppError('GRN_APPROVED', 'This GRN is approved and its supplier bill exists — void the bill or raise a credit note instead', 409)
    if (!(GRN_UNDOABLE as readonly string[]).includes(String(g.grnStatus))) throw new AppError('INVALID_STATE', `This GRN is ${String(g.grnStatus).replace(/_/g, ' ')} — nothing to undo`, 409)
    const tenantId = g.tenantId
    if (!tenantId) throw new AppError('SUPPLIER_HAS_NO_COMPANY', 'This receipt has no company', 422)
    const lines = await tx.goodsReceiptLine.findMany({ where: { receiptId: grnId }, select: { id: true, poLineId: true, receivedQty: true, billedQty: true, inventoryItemId: true, description: true } })
    const lineIds = lines.map((l) => l.id)
    if (lines.some((l) => (l.billedQty ?? 0) > 0) || (lineIds.length && await tx.grniMatch.count({ where: { receiptLineId: { in: lineIds }, status: { not: 'void' } } }))) {
      throw new AppError('GRN_BILLED', 'A supplier bill already covers this delivery — void the bill first', 409)
    }
    // Stock out.
    const lotIds: string[] = []
    for (const l of lines) for (const lot of await undoReceiptLineLotsTx(tx, l.id, actor.id, now)) lotIds.push(lot.lotId)
    // The books: every entry the receipt made, reversed.
    const refs = [`procurement.receipt:${grnId}`, ...lotIds.map((id) => `inventory.issue_on_receipt:${id}`)]
    const fixes = lineIds.length ? await tx.journalEntry.findMany({
      where: { tenantId, OR: lineIds.map((id) => ({ reference: { startsWith: `procurement.receipt_expense:${id}:` } })) }, select: { reference: true },
    }) : []
    for (const f of fixes) if (f.reference) refs.push(f.reference)
    const posted = await tx.journalEntry.findMany({ where: { tenantId, reference: { in: refs } }, select: { reference: true } })
    const reversed: string[] = []
    for (const e of posted) {
      const ref = e.reference!
      const cut = ref.indexOf(':')
      const rev = await reverseJournalEntry(tenantId, ref.slice(0, cut), ref.slice(cut + 1), `GRN ${g.grnNumber} undone: ${reason}`.slice(0, 480), { tx, postedBy: actor.id })
      if (rev.entryId) reversed.push(rev.entryId)
    }
    // The PO: what this GRN received comes off its lines; back to the buyer.
    const quantities = lines.map((l) => ({ receiptLineId: l.id, poLineId: l.poLineId, item: l.description, receivedQty: l.receivedQty }))
    for (const l of lines) {
      if (!l.poLineId || !(l.receivedQty > 0)) continue
      const pl = po.lines.find((x) => x.id === l.poLineId)
      if (!pl) continue
      await tx.purchaseOrderLine.update({ where: { id: pl.id }, data: { quantityReceived: Math.max(0, pl.quantityReceived - l.receivedQty) } })
      pl.quantityReceived = Math.max(0, pl.quantityReceived - l.receivedQty)
    }
    await tx.goodsReceiptLine.updateMany({ where: { receiptId: grnId }, data: { receivedQty: 0 } })
    const back = po.lines.some((l) => l.quantityReceived > 1e-9) ? 'partial' : po.sentAt ? 'sent' : 'approved'
    await tx.purchaseOrder.update({ where: { id: po.id }, data: { status: back } })
    await tx.goodsReceipt.update({
      where: { id: grnId },
      data: { grnStatus: 'undone', status: 'disputed', returnNote: reason, returnedById: actor.id, returnedAt: now, financeCheckedById: null, financeCheckedAt: null },
    })
    await logGrnTx(tx, po.id, actor.id, 'grn_undone', { grnId, grnNumber: g.grnNumber, from: g.grnStatus, to: 'undone', poFrom: po.status, poTo: back, note: reason, quantities, reversedEntries: reversed.length })
    return { id: grnId, grnNumber: g.grnNumber, grnStatus: 'undone' as const, from: String(g.grnStatus), poId: po.id, poStatus: back, tenantId, reversedEntryIds: reversed, quantities }
  }, { timeout: 60_000, maxWait: 15_000 })
  poTaskNotice('to_buy', r.poId, actor.id, `Receipt ${r.grnNumber} was undone: ${reason}`)
  return r
}

/**
 * Stock or expense, changed by finance at its GRN check (owner, 2026-11-18: "Receiver picks, finance can change"): a
 * line of a GRN waiting for finance (or for the CEO, by the CEO) gets another expense account, or a STOCK line is
 * turned into an expense. The receipt was already booked when the requester confirmed it, so the change is ONE entry
 * 'procurement.receipt_expense:<lineId>:<n>' moving the line's value:
 *   stock → expense      Dr the expense account / Cr 12x0 (per class and brand) — the line's lots are issued at once
 *                        (lib/stockLedger.ts expenseReceiptLineLotsTx; 409 STOCK_ALREADY_USED if any of it was used)
 *   expense → expense    Dr the new account / Cr the old one
 * An expensed line never goes back to stock (409 EXPENSED_STAYS_EXPENSE: nothing is left to put on the shelf — the
 * requester confirms a new receipt instead). The route proves the right (grn_finance; the CEO at either step).
 */
export async function setGrnLineExpense(grnId: string, lineId: string, actor: Actor, accountCode: string | null) {
  const { assertReceiptExpenseAccountTx } = await import('./receiving.js')
  const { expenseReceiptLineLotsTx } = await import('../../lib/stockLedger.js')
  const { postJournalEntry } = await import('../accounting/journal.js')
  const { CLASS_ACCOUNTS, NON_FOOD_EXPENSE_CODE, isNonFoodClass } = await import('../../lib/inventoryClass.js')
  return prisma.$transaction(async (tx) => {
    const g = await lockGrnTx(tx, grnId)
    // After the CEO's approval too (owner, 2026-11-23: "Yes, build it"): finance or the CEO, a correcting entry dated
    // today. The supplier's bill is untouched — it only ever moved 2015 → 2010, never the stock or expense account.
    const afterApproval = g.grnStatus === 'approved' && (isCeo(actor) || actor.role === 'finance')
    const allowed = g.grnStatus === 'finance_review' || (isCeo(actor) && g.grnStatus === 'ceo_review') || afterApproval
    if (!allowed) throw new AppError('INVALID_STATE', `This GRN is ${String(g.grnStatus).replace(/_/g, ' ')} — stock or expense is changed at finance's check, or after approval by finance or the CEO`, 409)
    if (!g.tenantId) throw new AppError('SUPPLIER_HAS_NO_COMPANY', 'This GRN has no company', 422)
    const line = await tx.goodsReceiptLine.findFirst({ where: { id: lineId, receiptId: grnId }, select: { id: true, description: true, expenseAccountCode: true } })
    if (!line) throw new NotFoundError('GoodsReceiptLine', lineId)
    const lots = await tx.stockLot.findMany({ where: { receiptLineId: line.id }, select: { id: true, conceptId: true, costClass: true } })
    const expensedLots = lots.filter((l) => isNonFoodClass(l.costClass))
    const was = line.expenseAccountCode ?? (lots.length > 0 && expensedLots.length === lots.length ? NON_FOOD_EXPENSE_CODE : null)
    if (accountCode === was) return { lineId, expenseAccountCode: was, changed: false }
    if (!accountCode) throw new AppError('EXPENSED_STAYS_EXPENSE', `${line.description} was expensed on arrival — it cannot be put back into stock`, 409)
    const acc = await assertReceiptExpenseAccountTx(tx, g.tenantId, accountCode)
    const memo = `${g.grnNumber}: ${line.description}`
    const lines: Array<{ accountCode: string; type: 'debit' | 'credit'; amountCents: number; memo: string; conceptId: string | null }> = []
    if (was == null) {
      for (const m of await expenseReceiptLineLotsTx(tx, line.id, actor.id)) {
        if (m.valueCents <= 0) continue
        lines.push({ accountCode: acc.code, type: 'debit', amountCents: m.valueCents, memo: `${memo} — expensed ${afterApproval ? 'after approval' : 'by finance'}`.slice(0, 250), conceptId: m.conceptId })
        lines.push({ accountCode: CLASS_ACCOUNTS[m.costClass].inv, type: 'credit', amountCents: m.valueCents, memo: `${memo} — out of stock`.slice(0, 250), conceptId: m.conceptId })
      }
    } else {
      const ins = expensedLots.length === 0 ? [] : await tx.stockMovement.findMany({ where: { lotId: { in: expensedLots.map((l) => l.id) }, kind: 'receipt' }, select: { lotId: true, valueCents: true } })
      const brandOf = new Map(expensedLots.map((l) => [l.id, l.conceptId]))
      const byBrand = new Map<string, { conceptId: string | null; cents: number }>()
      for (const m of ins) {
        const c = (m.lotId ? brandOf.get(m.lotId) : null) ?? null
        const b = byBrand.get(c ?? '') ?? { conceptId: c, cents: 0 }
        b.cents += toCents(m.valueCents)
        byBrand.set(c ?? '', b)
      }
      for (const b of byBrand.values()) {
        if (b.cents <= 0) continue
        lines.push({ accountCode: acc.code, type: 'debit', amountCents: b.cents, memo: `${memo} — expense account changed ${afterApproval ? 'after approval' : 'by finance'}`.slice(0, 250), conceptId: b.conceptId })
        lines.push({ accountCode: was, type: 'credit', amountCents: b.cents, memo: `${memo} — moved to ${acc.code}`.slice(0, 250), conceptId: b.conceptId })
      }
    }
    let entryId: string | null = null
    if (lines.length >= 2) {
      const n = await tx.journalEntry.count({ where: { tenantId: g.tenantId, reference: { startsWith: `procurement.receipt_expense:${line.id}:` } } })
      const total = lines.filter((l) => l.type === 'debit').reduce((s2, l) => s2 + l.amountCents, 0)
      const r = await postJournalEntry({
        tenantId: g.tenantId, sourceType: 'procurement.receipt_expense', sourceId: `${line.id}:${n + 1}`,
        description: `${g.grnNumber}: ${line.description} ${was == null ? 'expensed' : 'moved'} to ${acc.code} ${acc.name} — PKR ${(total / 100).toFixed(2)}`.slice(0, 250),
        entryDate: new Date(), postedBy: actor.id, lines,
      }, { tx })
      entryId = r.entryId ?? null
    }
    // Moved off the equipment holding account: it is no longer an asset line.
    await tx.goodsReceiptLine.update({ where: { id: line.id }, data: { expenseAccountCode: acc.code, assetClassId: null, assetLocationId: null } })
    await logGrnTx(tx, g.poId, actor.id, 'grn_line_expense', { grnId, grnNumber: g.grnNumber, lineId: line.id, item: line.description, from: was ?? 'stock', to: acc.code, journalEntryId: entryId, ...(afterApproval ? { afterApproval: true } : {}) })
    return { lineId, expenseAccountCode: acc.code, changed: true, journalEntryId: entryId }
  }, { timeout: 30_000 })
}

export interface ResubmitInput { invoiceNumber?: string; invoiceDate?: string; taxCents?: number | null; taxAuthority?: AuthorityKey | null; lines?: LineRate[]; note?: string | null }

/** The buyer corrected the GRN's invoice: buyer_fix → finance_review. Only the PO's buyer (or the CEO). */
export async function grnResubmit(grnId: string, actor: Actor, input: ResubmitInput) {
  const invoiceNumber = input.invoiceNumber != null ? invoiceNumberOf(input.invoiceNumber) : null
  const invoiceDate = input.invoiceDate != null ? invoiceDateOf(input.invoiceDate) : null
  // The buyer's resubmit never changes the sales tax (owner, 2026-12-08) — whatever finance set stays; finance sets it.
  const taxCents = input.taxCents !== undefined && mayGiveTax(actor) ? invoiceTaxOf(input.taxCents) : (input.taxCents != null ? (invoiceTaxOf(input.taxCents), undefined) : undefined)
  if (!mayGiveTax(actor)) input = { ...input, taxAuthority: undefined }
  const now = new Date()
  const r = await prisma.$transaction(async (tx) => {
    const g = await lockGrnTx(tx, grnId)
    const po = await lockPoTx(tx, g.poId)
    if (!isCeo(actor) && po.buyerUserId !== actor.id) throw new AppError('PO_NOT_YOUR_TASK', 'Only the buyer of this PO (or the CEO) corrects its GRN', 403)
    if (g.grnStatus !== 'buyer_fix') throw new AppError('INVALID_STATE', `This GRN is ${String(g.grnStatus).replace(/_/g, ' ')} — not returned to the buyer`, 409)
    // Only lines this GRN received may be re-priced here.
    const rlPoLines = new Set((await tx.goodsReceiptLine.findMany({ where: { receiptId: grnId }, select: { poLineId: true } })).map((l) => l.poLineId))
    for (const l of input.lines ?? []) if (!rlPoLines.has(l.poLineId)) throw new AppError('LINE_NOT_ON_GRN', 'That line is not on this GRN', 422)
    const changes = await applyLineRatesTx(tx, po, input.lines)
    await tx.goodsReceipt.update({
      where: { id: grnId },
      data: {
        grnStatus: 'finance_review', ...(invoiceNumber ? { invoiceNumber } : {}), ...(invoiceDate ? { invoiceDate } : {}),
        ...(taxCents !== undefined ? { invoiceTaxCents: taxCents } : {}), ...(input.taxAuthority !== undefined ? { invoiceTaxAuthority: input.taxAuthority } : {}),
      },
    })
    await logGrnTx(tx, g.poId, actor.id, 'grn_resubmitted', {
      grnId, grnNumber: g.grnNumber, from: 'buyer_fix', to: 'finance_review',
      ...(invoiceNumber && invoiceNumber !== g.invoiceNumber ? { invoiceNumber: { from: g.invoiceNumber, to: invoiceNumber } } : {}),
      ...(invoiceDate && input.invoiceDate !== (g.invoiceDate ? g.invoiceDate.toISOString().slice(0, 10) : null) ? { invoiceDate: { from: g.invoiceDate?.toISOString().slice(0, 10) ?? null, to: input.invoiceDate } } : {}),
      ...(taxCents !== undefined && taxCents !== (g.invoiceTaxCents == null ? null : toCents(g.invoiceTaxCents)) ? { taxCents: { from: g.invoiceTaxCents == null ? null : toCents(g.invoiceTaxCents), to: taxCents } } : {}),
      ...(input.taxAuthority !== undefined && input.taxAuthority !== g.invoiceTaxAuthority ? { taxAuthority: { from: g.invoiceTaxAuthority, to: input.taxAuthority } } : {}),
      ...(changes.length ? { rateChanges: changes } : {}),
      ...(input.note?.trim() ? { note: input.note.trim().slice(0, 500) } : {}),
    })
    const { syncPoCashVoucherTx } = await import('./poCashSync.js')
    await syncPoCashVoucherTx(tx, g.poId, actor.id)
    return { id: grnId, grnStatus: 'finance_review' as const, returnCount: g.returnCount, rateChanges: changes, poId: g.poId }
  })
  await (await import('./poCashSync.js')).afterPoTotalChanged(r.poId, actor.id)
  const { approvalWaiting } = await import('../approvals/notify.js')
  approvalWaiting('grn_finance', grnId, { round: `finance_review:r${r.returnCount}:${now.toISOString()}`, actorId: actor.id })
  return r
}

/** A GRN's received lines as bill lines, at the PO line's current rate (the ONE builder: approval and re-bill). */
function grnBillLines(
  grnLines: Array<{ id: string; receivedQty: number; poLineId: string | null; inventoryItemId: string | null; description: string | null }>,
  poLines: Array<{ id: string; unitCostCents: number; orderUnitFactor: number | null; orderUnitCostCents: number | null }>,
) {
  const lines = grnLines.filter((l) => l.receivedQty > 0 && l.poLineId).map((l) => {
    const pl = poLines.find((x) => x.id === l.poLineId)!
    return {
      inventoryItemId: l.inventoryItemId, poLineId: pl.id, receiptLineId: l.id,
      description: l.description ?? 'Item',
      quantity: l.receivedQty, unitCostCents: pl.unitCostCents,
      lineTotalCents: lineValueCents({ quantityOrdered: l.receivedQty, unitCostCents: pl.unitCostCents, orderUnitFactor: pl.orderUnitFactor, orderUnitCostCents: pl.orderUnitCostCents }),
    }
  })
  if (lines.length === 0) throw new AppError('NO_LINES', 'Nothing was received on this GRN', 422)
  return lines
}

/**
 * Book an approved GRN's bill AGAIN after that bill was voided (owner, 2026-11-24: "Voided this voucher, also voided
 * the bill, want to change tax amount, who can do it?"). The GRN stays approved — the goods, their rates and the
 * approvals stand; only the invoice's sales tax (and its authority) may be given again. ONE transaction through the
 * bill engine: a new bill `<invoice no.>-R<n>` (the voided one keeps its number), the GRN re-pointed to it, any
 * UNPAID pay-back voucher still on the voided bill cancelled, and — on a cash PO with no advance — a fresh pay-back
 * voucher for what the new bill owes. Refused unless the GRN is approved and its bill is void (409 BILL_NOT_VOID).
 * Who: the CEO; finance holding `accounting` only when the tax is not raised above the voided bill's (the route).
 */
export async function rebillGrn(grnId: string, actor: Actor, input: { taxCents: number; taxAuthority?: AuthorityKey | null; reason: string }) {
  const reason = assertNote(input.reason)
  const g = await prisma.goodsReceipt.findUnique({ where: { id: grnId }, include: { lines: true } })
  if (!g || !g.grnNumber || !g.poId) throw new NotFoundError('GoodsReceipt', grnId)
  if (g.grnStatus !== 'approved' || !g.supplierBillId) throw new AppError('INVALID_STATE', `This GRN is ${String(g.grnStatus).replace(/_/g, ' ')} — only an approved GRN whose bill was voided is billed again`, 409)
  if (!g.invoiceNumber || !g.invoiceDate) throw new AppError('INVOICE_REQUIRED', 'This GRN has no invoice number / date', 422)
  const old = await prisma.supplierBill.findUniqueOrThrow({ where: { id: g.supplierBillId }, select: { id: true, status: true, billNumber: true, taxCents: true, taxAuthority: true } })
  if (old.status !== 'void') throw new AppError('BILL_NOT_VOID', `Bill ${old.billNumber} of this GRN is still live — void it first, then book it again`, 409)
  if (!isCeo(actor) && input.taxCents > toCents(old.taxCents)) throw new ForbiddenError('Only the CEO books it again with MORE sales tax than before')
  const po = await prisma.purchaseOrder.findUniqueOrThrow({ where: { id: g.poId }, include: { lines: true } })
  const lines = grnBillLines(g.lines, po.lines)
  const authority = input.taxAuthority !== undefined ? input.taxAuthority : (isAuthorityKey(g.invoiceTaxAuthority) ? g.invoiceTaxAuthority : null)
  const base = g.invoiceNumber.replace(/-R\d+$/, '')
  const used = await prisma.supplierBill.count({ where: { supplierId: g.supplierId, billNumber: { startsWith: `${base}-R` } } })
  const billNumber = `${base}-R${used + 1}`.slice(0, 100)
  const prepared = await prepareBill({
    supplierId: g.supplierId, poId: g.poId, billNumber, billDate: g.invoiceDate.toISOString().slice(0, 10),
    notes: `${g.grnNumber} of ${po.reference ?? 'PO'} — booked again after ${old.billNumber} was voided: ${reason}`.slice(0, 500),
    lines, createdBy: actor.id, actorRole: actor.role, viaGrn: true, taxCents: input.taxCents, taxAuthority: authority,
  })
  await ensureFifoReady(prepared.tenantId)
  const bill = await prisma.$transaction(async (tx) => {
    // The claim: still approved and still on the voided bill (two clicks never book two bills).
    const claimed = await tx.goodsReceipt.updateMany({
      where: { id: grnId, grnStatus: 'approved', supplierBillId: old.id },
      data: { invoiceTaxCents: input.taxCents, invoiceTaxAuthority: authority },
    })
    if (claimed.count === 0) throw new AppError('INVALID_STATE', 'This GRN changed meanwhile — reload it', 409)
    const stillVoid = await tx.supplierBill.findUniqueOrThrow({ where: { id: old.id }, select: { status: true } })
    if (stillVoid.status !== 'void') throw new AppError('BILL_NOT_VOID', `Bill ${old.billNumber} is live again — reload`, 409)
    let b
    try {
      b = await insertBillTx(tx, prepared)
    } catch (err) {
      if (err instanceof AppError && err.code === 'DUPLICATE_BILL') throw new AppError('BILL_NUMBER_TAKEN', err.message, 409)
      throw err
    }
    await tx.goodsReceipt.update({ where: { id: grnId }, data: { supplierBillId: b.id } })
    // A pay-back voucher still waiting on the voided bill can never be paid: cancel it (a paid one is never touched).
    const stale = await tx.cashVoucher.findMany({
      where: { reimbursesBillId: old.id, status: { in: ['submitted', 'finance_approved', 'approved', 'returned'] } }, select: { id: true, number: true },
    })
    for (const v of stale) {
      await tx.cashVoucher.update({
        where: { id: v.id },
        data: { status: 'cancelled', cancelledById: actor.id, cancelledAt: new Date(), cancelNote: `Bill ${old.billNumber} was voided and booked again as ${b.billNumber}`.slice(0, 500), reimbursesBillId: null, voidedBillId: old.id },
      })
    }
    const { paysBuyerBackTx, raiseReimbursementTx } = await import('./poCash.js')
    const payBack = await paysBuyerBackTx(tx, { id: g.poId!, payByCash: po.payByCash, cashAfterPurchase: po.cashAfterPurchase })
      ? await raiseReimbursementTx(tx, { billId: b.id, poId: g.poId!, grnNumber: g.grnNumber!, approverId: g.approvedById ?? actor.id, financeCheckedById: g.financeCheckedById })
      : null
    await logGrnTx(tx, g.poId!, actor.id, 'grn_rebilled', {
      grnId, grnNumber: g.grnNumber, voidedBillId: old.id, voidedBillNumber: old.billNumber, supplierBillId: b.id, billNumber: b.billNumber,
      taxCents: { from: toCents(old.taxCents), to: input.taxCents }, totalCents: toCents(b.totalCents), reason,
      cancelledVouchers: stale.map((v) => v.number), ...(payBack && { payBackVoucherId: payBack.id, payBackVoucherNumber: payBack.number }),
    })
    return { ...b, payBack, cancelled: stale }
  }, { timeout: 30_000 })
  await afterBillCreated(prepared, bill)
  grnPayNotice(grnId, actor.id)
  if (!bill.payBack) await (await import('./poAdvanceSettle.js')).settleBillFromAdvanceQuietly(bill.id)
  if (bill.payBack) {
    const { voucherTaskNotice } = await import('../trustops/cashVouchers.js')
    voucherTaskNotice('approved', bill.payBack.id, actor.id)
  }
  return {
    id: grnId, tenantId: prepared.tenantId, grnNumber: g.grnNumber, supplierBillId: bill.id, billNumber: bill.billNumber, totalCents: toCents(bill.totalCents),
    voidedBillId: old.id, voidedBillNumber: old.billNumber, taxFromCents: toCents(old.taxCents), taxCents: input.taxCents,
    payBackVoucher: bill.payBack, cancelledVouchers: bill.cancelled,
  }
}

/**
 * The sales tax on a GRN's invoice, set by FINANCE (owner, 2026-12-08: the buyer typed the invoice number into the
 * sales-tax box and the pay-back voucher was approved with it — "give finance option to edit sales tax amount in
 * approved GRN or approved voucher"). Who: finance holding `accounting`, or the CEO (the route); never the buyer.
 *
 *  · BEFORE the CEO's approval (finance at finance_review; the CEO at finance_review or ceo_review): the figure on
 *    the GRN is replaced — nothing is booked yet, the bill made at approval reads it. A GRN finance already passed is
 *    pulled back first (409 PULL_BACK_FIRST), so the CEO never approves a figure that moved under him.
 *  · AFTER approval (the bill is live): only DOWN, and only while its pay-back voucher is not paid. ONE transaction
 *    through the existing engines: a tax-only credit note on the bill (creditNotes.ts createTaxCreditTx — Dr 2010 / Cr
 *    the input-tax account the bill debited), the GRN's figure, and the UNPAID pay-back voucher's amount = what the
 *    bill now owes (never edited by hand). Reason ≥10. Refused: a void bill (409 BILL_NOT_OPEN — book it again), a paid
 *    voucher (409 VOUCHER_PAID — void it with the tax correction), more tax than booked (409 TAX_RAISE_NEEDS_REBILL —
 *    void the bill and book it again), the same figure (422 NOTHING_TO_CORRECT).
 */
export async function setGrnTax(grnId: string, actor: Actor, input: { taxCents: number; taxAuthority?: AuthorityKey | null; reason?: string | null }) {
  const taxCents = invoiceTaxOf(input.taxCents)!
  const head = await prisma.goodsReceipt.findUnique({ where: { id: grnId }, select: { grnStatus: true, grnNumber: true, poId: true } })
  if (!head || !head.grnNumber || !head.poId) throw new NotFoundError('GoodsReceipt', grnId)
  if (head.grnStatus !== 'approved') {
    return prisma.$transaction(async (tx) => {
      const g = await lockGrnTx(tx, grnId)
      if (g.grnStatus === 'ceo_review' && !isCeo(actor)) throw new AppError('PULL_BACK_FIRST', 'This GRN is with the CEO — pull it back, then change the sales tax', 409)
      if (g.grnStatus !== 'finance_review' && g.grnStatus !== 'ceo_review') throw new AppError('INVALID_STATE', `This GRN is ${String(g.grnStatus).replace(/_/g, ' ')} — the sales tax is set at finance's check`, 409)
      const from = g.invoiceTaxCents == null ? null : toCents(g.invoiceTaxCents)
      const authority = input.taxAuthority !== undefined ? input.taxAuthority : (isAuthorityKey(g.invoiceTaxAuthority) ? g.invoiceTaxAuthority : null)
      await tx.goodsReceipt.update({ where: { id: grnId }, data: { invoiceTaxCents: taxCents, invoiceTaxAuthority: authority } })
      await logGrnTx(tx, g.poId, actor.id, 'grn_tax_set', { grnId, grnNumber: g.grnNumber, taxCents: { from, to: taxCents }, taxAuthority: authority, ...(input.reason?.trim() ? { reason: input.reason.trim().slice(0, 500) } : {}) })
      return { id: grnId, tenantId: g.tenantId, grnNumber: g.grnNumber, afterApproval: false as const, taxFromCents: from, taxCents, creditNote: null, voucher: null }
    })
  }
  const reason = assertNote(input.reason, 'Say why the sales tax is corrected')
  const { billTaxLeftCents, createTaxCreditTx } = await import('./creditNotes.js')
  const { billDueCents } = await import('./service.js')
  const r = await prisma.$transaction(async (tx) => {
    const g = await lockGrnTx(tx, grnId)
    if (g.grnStatus !== 'approved' || !g.supplierBillId) throw new AppError('INVALID_STATE', 'This GRN changed meanwhile — reload it', 409)
    await tx.$queryRaw`SELECT id FROM supplier_bills WHERE id = ${g.supplierBillId} FOR UPDATE`
    const bill = await tx.supplierBill.findUniqueOrThrow({ where: { id: g.supplierBillId }, select: { id: true, status: true, billNumber: true } })
    if (bill.status === 'void' || bill.status === 'draft') throw new AppError('BILL_NOT_OPEN', `Bill ${bill.billNumber} is void — book the bill again with the right sales tax`, 409)
    const from = await billTaxLeftCents(tx, bill.id)
    if (taxCents === from) throw new AppError('NOTHING_TO_CORRECT', `The bill already carries sales tax of ${fmtPkrCents(from)}`, 422)
    if (taxCents > from) throw new AppError('TAX_RAISE_NEEDS_REBILL', `The bill carries ${fmtPkrCents(from)} of sales tax. To book MORE, void the bill and book it again on this GRN`, 409)
    const voucher = await tx.cashVoucher.findUnique({ where: { reimbursesBillId: bill.id }, select: { id: true, number: true, status: true, amountCents: true } })
    if (voucher && !['submitted', 'finance_approved', 'approved', 'returned'].includes(voucher.status)) {
      throw new AppError('VOUCHER_PAID', `Voucher ${voucher.number} for this bill is already ${voucher.status} — void the voucher with the tax correction instead`, 409)
    }
    const cn = await createTaxCreditTx(tx, { billId: bill.id, taxCents: from - taxCents, note: `${g.grnNumber}: ${reason}`, createdBy: actor.id })
    await tx.goodsReceipt.update({ where: { id: grnId }, data: { invoiceTaxCents: taxCents } })
    let v: { id: string; number: string; fromCents: number; amountCents: number; cancelled: boolean } | null = null
    if (voucher) {
      const due = billDueCents(await tx.supplierBill.findUniqueOrThrow({ where: { id: bill.id }, select: { totalCents: true, whtCents: true, paidCents: true, creditedCents: true } }))
      if (due > 0) {
        await tx.cashVoucher.update({ where: { id: voucher.id }, data: { amountCents: due } })
      } else {
        await tx.cashVoucher.update({ where: { id: voucher.id }, data: { status: 'cancelled', cancelledById: actor.id, cancelledAt: new Date(), cancelNote: `Bill ${bill.billNumber} owes nothing after its sales tax was corrected`.slice(0, 500), reimbursesBillId: null, voidedBillId: bill.id } })
      }
      v = { id: voucher.id, number: voucher.number, fromCents: voucher.amountCents, amountCents: Math.max(0, due), cancelled: !(due > 0) }
      await tx.auditLog.create({
        data: {
          category: 'accounting', action: 'cash_voucher.tax_corrected', entity: 'CashVoucher', entityId: voucher.id, tenantId: g.tenantId,
          userId: actor.id, before: { amountCents: voucher.amountCents }, after: { amountCents: Math.max(0, due), cancelled: !(due > 0) },
          metadata: { grnId, grnNumber: g.grnNumber, billId: bill.id, billNumber: bill.billNumber, taxCents: { from, to: taxCents }, creditNote: cn.number, reason, actorRole: actor.role } as Prisma.InputJsonValue,
        },
      })
    }
    await logGrnTx(tx, g.poId, actor.id, 'grn_tax_corrected', {
      grnId, grnNumber: g.grnNumber, afterApproval: true, taxCents: { from, to: taxCents }, supplierBillId: bill.id, billNumber: bill.billNumber,
      creditNoteId: cn.creditNoteId, creditNoteNumber: cn.number, ...(v && { voucherId: v.id, voucherNumber: v.number, voucherAmountCents: { from: v.fromCents, to: v.amountCents } }), reason,
    })
    return { id: grnId, tenantId: g.tenantId, grnNumber: g.grnNumber, afterApproval: true as const, taxFromCents: from, taxCents, creditNote: { id: cn.creditNoteId, number: cn.number, taxCents: cn.taxCents }, voucher: v, billNumber: bill.billNumber }
  }, { timeout: 30_000 })
  return r
}

/**
 * The CEO's final approval (the route proved the right): ceo_review → approved, and the supplier bill is created in
 * the SAME transaction through the bill engine (header). 409 BILL_NUMBER_TAKEN when the supplier already has a bill
 * with the invoice number; a bill dated in a closed month is refused by the posting (nothing is saved).
 */
export async function approveGrn(grnId: string, actor: Actor) {
  const g = await prisma.goodsReceipt.findUnique({
    where: { id: grnId },
    include: { lines: true },
  })
  if (!g || !g.grnNumber || !g.poId) throw new NotFoundError('GoodsReceipt', grnId)
  if (g.grnStatus !== 'ceo_review') throw new AppError('INVALID_STATE', `This GRN is ${String(g.grnStatus).replace(/_/g, ' ')} — not waiting for the CEO`, 409)
  if (!g.invoiceNumber || !g.invoiceDate) throw new AppError('INVOICE_REQUIRED', 'This GRN has no invoice number / date', 422)
  const po = await prisma.purchaseOrder.findUniqueOrThrow({ where: { id: g.poId }, include: { lines: true } })
  const taken = await prisma.supplierBill.findFirst({ where: { supplierId: g.supplierId, billNumber: g.invoiceNumber }, select: { id: true } })
  if (taken) throw new AppError('BILL_NUMBER_TAKEN', `${g.invoiceNumber} is already a bill of this supplier — the buyer must correct the invoice number (return the GRN)`, 409)
  const lines = grnBillLines(g.lines, po.lines)
  const prepared = await prepareBill({
    supplierId: g.supplierId, poId: g.poId, billNumber: g.invoiceNumber, billDate: g.invoiceDate.toISOString().slice(0, 10),
    notes: `${g.grnNumber} of ${po.reference ?? 'PO'}`, lines, createdBy: actor.id, actorRole: actor.role, viaGrn: true,
    // The invoice's sales tax (input tax, booked by authority by the bill engine); no authority = the supplier's usual one.
    taxCents: g.invoiceTaxCents == null ? 0 : toCents(g.invoiceTaxCents),
    taxAuthority: isAuthorityKey(g.invoiceTaxAuthority) ? g.invoiceTaxAuthority : null,
  })
  await ensureFifoReady(prepared.tenantId)
  const now = new Date()
  const bill = await prisma.$transaction(async (tx) => {
    const claimed = await tx.goodsReceipt.updateMany({
      where: { id: grnId, grnStatus: 'ceo_review' },
      data: { grnStatus: 'approved', approvedById: actor.id, approvedAt: now },
    })
    if (claimed.count === 0) throw new AppError('INVALID_STATE', 'This GRN was decided meanwhile — reload it', 409)
    let b
    try {
      b = await insertBillTx(tx, prepared)
    } catch (err) {
      if (err instanceof AppError && err.code === 'DUPLICATE_BILL') throw new AppError('BILL_NUMBER_TAKEN', err.message, 409)
      throw err
    }
    await tx.goodsReceipt.update({ where: { id: grnId }, data: { supplierBillId: b.id } })
    // A cash PO bought with the buyer's own money (owner, 2026-11-18: no advance): his pay-back voucher at the bill.
    // Also an older PO whose advance was rejected / cancelled: no cash reached the buyer (owner, 2026-11-18).
    const payBack = await (await import('./poCash.js')).paysBuyerBackTx(tx, { id: g.poId!, payByCash: po.payByCash, cashAfterPurchase: po.cashAfterPurchase })
      ? await (await import('./poCash.js')).raiseReimbursementTx(tx, { billId: b.id, poId: g.poId!, grnNumber: g.grnNumber!, approverId: actor.id, financeCheckedById: g.financeCheckedById })
      : null
    await logGrnTx(tx, g.poId!, actor.id, 'grn_approved', { grnId, grnNumber: g.grnNumber, from: 'ceo_review', to: 'approved', supplierBillId: b.id, billNumber: b.billNumber, totalCents: toCents(b.totalCents), ...(payBack && { payBackVoucherId: payBack.id, payBackVoucherNumber: payBack.number }) })
    return { ...b, payBack }
  }, { timeout: 30_000 })
  await afterBillCreated(prepared, bill)
  grnPayNotice(grnId, actor.id)
  // An older PO whose cash advance was paid into the buyer's box: that cash pays this bill by itself (owner,
  // 2026-11-20; poAdvanceSettle.ts). Never fails the approval.
  if (!bill.payBack) await (await import('./poAdvanceSettle.js')).settleBillFromAdvanceQuietly(bill.id)
  if (bill.payBack) {
    const { voucherTaskNotice } = await import('../trustops/cashVouchers.js')
    voucherTaskNotice('approved', bill.payBack.id, actor.id)
  }
  return { id: grnId, grnStatus: 'approved' as const, supplierBillId: bill.id, billNumber: bill.billNumber, totalCents: toCents(bill.totalCents), payByCash: po.payByCash, payBackVoucher: bill.payBack }
}

// ─── My tasks ────────────────────────────────────────────────────────────────

/** The caller's own tasks in their companies (owner: "users see only pending tasks assigned to them"). */
/**
 * The caller's own purchasing tasks. `allToConfirm` (the CEO — owner, 2026-11-18: "approvals that are in that section
 * need to hit my approval box … for example marking recvd on the grn"): every PO of these companies waiting for its
 * receipt to be confirmed, not only the ones the caller raised — the CEO may confirm any (confirmReceipt's own rule).
 */
export async function myTasks(userId: string, tenantIds: string[], opts: { allToConfirm?: boolean } = {}) {
  if (tenantIds.length === 0) return { toBuy: [], toConfirm: [], toFix: [] }
  const supplier = { tenantId: { in: tenantIds } }
  const poInclude = {
    supplier: { select: { id: true, name: true, tenantId: true, systemKind: true } },
    lines: { include: { inventoryItem: { select: { name: true, unit: true, category: true } } } },
  } satisfies Prisma.PurchaseOrderInclude
  const [toBuy, toConfirm, fixGrns] = await Promise.all([
    prisma.purchaseOrder.findMany({ where: { buyerUserId: userId, grnWorkflow: true, status: { in: [...BUYER_STAGE] }, supplier }, include: poInclude, orderBy: { approvedAt: 'asc' }, take: 200 }),
    prisma.purchaseOrder.findMany({ where: { ...(opts.allToConfirm ? {} : { createdBy: userId }), grnWorkflow: true, status: 'completed', supplier }, include: poInclude, orderBy: { completedAt: 'asc' }, take: 200 }),
    prisma.goodsReceipt.findMany({
      where: { grnStatus: 'buyer_fix', tenantId: { in: tenantIds }, poId: { not: null } },
      include: { lines: true },
      orderBy: { returnedAt: 'asc' }, take: 200,
    }),
  ])
  const fixPos = fixGrns.length ? await prisma.purchaseOrder.findMany({ where: { id: { in: fixGrns.map((g) => g.poId!) }, buyerUserId: userId }, include: poInclude }) : []
  const poById = new Map(fixPos.map((p) => [p.id, p]))
  const files = await prisma.cashVoucherAttachment.groupBy({
    by: ['ownerId'], where: { kind: RECORD_FILE_KIND, ownerType: PO_FILE_OWNER, ownerId: { in: [...toBuy, ...toConfirm, ...fixPos].map((p) => p.id) } }, _count: { _all: true },
  })
  const fileCount = new Map(files.map((f) => [f.ownerId!, f._count._all]))
  const shapePo = <T extends { id: string; totalCents: unknown }>(p: T) => ({ ...p, totalCents: toCents(p.totalCents as never), invoiceFiles: fileCount.get(p.id) ?? 0 })
  // Who raised each PO to confirm (the CEO's list holds other people's).
  const raiserIds = [...new Set(toConfirm.map((p) => p.createdBy).filter((x): x is string => !!x))]
  const raisers = raiserIds.length ? await prisma.user.findMany({ where: { id: { in: raiserIds } }, select: { id: true, name: true } }) : []
  const raiserName = new Map(raisers.map((u) => [u.id, u.name]))
  return {
    toBuy: toBuy.map(shapePo),
    toConfirm: toConfirm.map((p) => ({ ...shapePo(p), raisedByName: p.createdBy ? raiserName.get(p.createdBy) ?? null : null, mine: p.createdBy === userId })),
    toFix: fixGrns.filter((g) => poById.has(g.poId!)).map((g) => ({ ...g, po: shapePo(poById.get(g.poId!)!) })),
  }
}

// ─── The bell (queued after commit; never fails the action) ─────────────────

type PoTask = 'to_buy' | 'to_confirm' | 'to_fix'

/** Tell the person a task just landed on: the buyer (to buy / to fix) or the requester (to confirm). */
export function poTaskNotice(task: PoTask, poId: string, actorId: string | null, note?: string | null, grnId?: string | null): void {
  queueStaffNotify(async () => {
    const po = await serviceClient.purchaseOrder.findUnique({
      where: { id: poId },
      select: { id: true, reference: true, status: true, createdBy: true, buyerUserId: true, updatedAt: true, supplier: { select: { name: true, tenantId: true } } },
    })
    if (!po) return 0
    const ref = po.reference ?? `PO ${po.id.slice(-8).toUpperCase()}`
    let userId: string | null
    let title: string
    if (task === 'to_confirm') {
      if (po.status !== 'completed') return 0
      userId = po.createdBy
      title = `${ref} bought — confirm what you received`
    } else if (task === 'to_buy') {
      if (!(BUYER_STAGE as readonly string[]).includes(po.status)) return 0
      userId = po.buyerUserId
      title = note ? `${ref} sent back by the requester — not received as completed` : `${ref} approved — buy it from ${po.supplier.name}`
    } else {
      userId = po.buyerUserId
      title = `${ref}: the GRN was returned — correct the invoice`
    }
    if (!userId) return 0
    const row: NotifyInput = {
      userId, tenantId: po.supplier.tenantId, kind: 'task.next', severity: note ? 'warning' : 'info', title,
      body: note ? `Note: ${note}` : null, link: '/procurement?tab=tasks', entityType: 'purchase_order', entityId: po.id, actorId,
      dedupeKey: `task.next:po:${po.id}:${task}:${grnId ?? ''}:${po.updatedAt.toISOString()}`.slice(0, 200),
    }
    return notifyStaffMany([row])
  })
}

/** The CEO approved the GRN: finance (with accounting) pays the supplier — from the buyer's box or Supplier payments. */
function grnPayNotice(grnId: string, actorId: string): void {
  queueStaffNotify(async () => {
    const g = await serviceClient.goodsReceipt.findUnique({ where: { id: grnId }, select: { tenantId: true, grnNumber: true, poId: true, supplierBillId: true, supplierId: true, grnStatus: true } })
    if (!g?.tenantId || g.grnStatus !== 'approved' || !g.poId) return 0
    const [po, sup] = await Promise.all([
      serviceClient.purchaseOrder.findUnique({ where: { id: g.poId }, select: { payByCash: true, cashAfterPurchase: true, reference: true, buyerUserId: true } }),
      serviceClient.supplier.findUnique({ where: { id: g.supplierId }, select: { name: true } }),
    ])
    const users = await serviceClient.user.findMany({
      where: { role: 'finance', isActive: true, accountStatus: 'active', deletedAt: null, OR: [{ tenantId: g.tenantId }, { tenantMemberships: { some: { tenantId: g.tenantId } } }] },
      select: { id: true, role: true, moduleAllow: true, moduleDeny: true },
    })
    const ids: string[] = []
    for (const u of users) {
      if ((await effectiveModulesForUser({ role: u.role, moduleAllow: u.moduleAllow, moduleDeny: u.moduleDeny })).has('accounting')) ids.push(u.id)
    }
    if (po?.payByCash && po.buyerUserId) ids.push(po.buyerUserId)
    const payBackRaised = !!g.supplierBillId && !!(await serviceClient.cashVoucher.findUnique({ where: { reimbursesBillId: g.supplierBillId }, select: { id: true } }))
    const body = payBackRaised
      ? 'The buyer paid with his own money: pay him back on the cash voucher raised for this bill (Cash vouchers) — that pays the bill.'
      : po?.payByCash
      ? "Paid by cash: pay the bill from the buyer's petty-cash box (Petty cash → spend → supplier bill)."
      : 'Pay the supplier through Supplier payments.'
    const rows: NotifyInput[] = [...new Set(ids)].map((userId) => ({
      userId, tenantId: g.tenantId, kind: 'task.next', severity: 'info', title: `GRN approved — pay ${sup?.name ?? 'the supplier'} (${g.grnNumber})`,
      body, link: '/procurement?tab=bills', entityType: 'goods_receipt', entityId: grnId, actorId,
      dedupeKey: `task.next:grn:${grnId}:pay`,
    }))
    return notifyStaffMany(rows)
  })
}
