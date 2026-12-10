// Withholding tax typed by hand on a supplier bill already booked (owner, 2026-12-10: "Need to put withholding tax
// here also, tax is calculated manually for now, do this for old supplier bills also").
//
//   PUT /procurement/bills/:id/withholding {whtCents, whtSection?, reason ≥10}
//       the CEO, or finance holding `accounting`; the bill's company (the route's guardBill, else 404).
//
// A bill books its withholding once: Cr 2040 WHT payable, and 2010 owes the supplier the rest. Changing it later is
// ONE correcting entry 'supplier.bill_wht:<billId>:<n>' for the DIFFERENCE — more tax: Dr 2010 / Cr 2040; less:
// Dr 2040 / Cr 2010 — dated the BILL's date, or today when that day's books are closed. The bill's stored figures
// (whtCents, whtSection; whtRateBps cleared = typed) change in the same transaction, so "still due" everywhere, AP
// aging and the bill's status follow; an UNPAID pay-back voucher on the bill is brought to what the bill now owes.
//
// Refused: a credit note / void / draft bill (409 BILL_NOT_OPEN); more than the bill before sales tax (422
// WHT_OVER_BILL); more than the supplier is still owed plus what is withheld now — he was already paid it, recover it
// from him first (422 WHT_OVER_DUE); tax with no section (422 WHT_SECTION_REQUIRED); the same figure (422
// NOTHING_TO_CHANGE); a pay-back voucher already paid (409 VOUCHER_PAID).
// A void of the bill takes these changes off too (service.ts voidBill → reverseWithholdingChangesTx).
import type { Prisma } from '@prisma/client'
import { prisma } from '../../lib/prisma.js'
import { AppError, NotFoundError } from '../../lib/errors.js'
import { fmtPkrCents, toCents } from '../../lib/money.js'
import { ACCT, postJournalEntry } from '../accounting/journal.js'
import { whtSectionOrNull, WHT_SECTION_LABEL, type WhtSection } from '../../lib/withholding.js'
import { billDueCents, settledStatus } from './service.js'

type Tx = Prisma.TransactionClient
export const BILL_WHT_SOURCE = 'supplier.bill_wht'
const CLOSED_CODES = ['PERIOD_LOCKED', 'CEO_ONLY_CLOSED_BOOKS', 'BOOKS_CLOSED']

async function postChangeTx(tx: Tx, a0: { tenantId: string; billId: string; seq: number | string; deltaCents: number; memo: string; entryDate: Date; userId: string; description: string }) {
  const a = { ...a0, tx, description: a0.description.slice(0, 500), memo: a0.memo.slice(0, 250) }
  const up = a.deltaCents > 0
  const amt = Math.abs(a.deltaCents)
  return postJournalEntry({
    tenantId: a.tenantId, sourceType: BILL_WHT_SOURCE, sourceId: `${a.billId}:${a.seq}`, description: a.description,
    entryDate: a.entryDate, postedBy: a.userId,
    lines: [
      { accountCode: up ? ACCT.AP_SUPPLIERS : ACCT.WHT_PAYABLE, type: 'debit', amountCents: amt, memo: a.memo },
      { accountCode: up ? ACCT.WHT_PAYABLE : ACCT.AP_SUPPLIERS, type: 'credit', amountCents: amt, memo: a.memo },
    ],
  }, { tx: a.tx })
}

/** Net withholding the correcting entries of a bill have added so far (credits − debits on 2040). */
async function changedSoFarTx(tx: Tx, tenantId: string, billId: string): Promise<{ netCents: number; count: number }> {
  const entries = await tx.journalEntry.findMany({
    where: { tenantId, reference: { startsWith: `${BILL_WHT_SOURCE}:${billId}:` } },
    select: { lines: { select: { type: true, amountCents: true, account: { select: { code: true } } } } },
  })
  let net = 0
  for (const e of entries) for (const l of e.lines) if (l.account.code === ACCT.WHT_PAYABLE) net += (l.type === 'credit' ? 1 : -1) * toCents(l.amountCents)
  return { netCents: net, count: entries.length }
}

/** A voided bill: whatever the later withholding changes added comes off again (one entry, dated today). */
export async function reverseWithholdingChangesTx(tx: Tx, billId: string, userId: string): Promise<void> {
  const bill = await tx.supplierBill.findUnique({ where: { id: billId }, select: { billNumber: true, supplier: { select: { tenantId: true } } } })
  const tenantId = bill?.supplier.tenantId
  if (!bill || !tenantId) return
  const { netCents } = await changedSoFarTx(tx, tenantId, billId)
  if (netCents === 0) return
  await postChangeTx(tx, {
    tenantId, billId, seq: 'void', deltaCents: -netCents, entryDate: new Date(), userId,
    description: `Bill ${bill.billNumber} voided — its withholding change taken off`, memo: `WHT change of bill ${bill.billNumber} reversed (bill void)`,
  })
}

export async function setBillWithholding(input: { billId: string; whtCents: number; whtSection?: WhtSection | 'none' | null; reason: string; userId: string }) {
  return prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM supplier_bills WHERE id = ${input.billId} FOR UPDATE`
    const bill = await tx.supplierBill.findUnique({
      where: { id: input.billId },
      select: {
        id: true, billNumber: true, kind: true, status: true, billDate: true, subtotalCents: true, totalCents: true, whtCents: true, paidCents: true,
        creditedCents: true, whtSection: true, supplier: { select: { name: true, tenantId: true, defaultWhtSection: true } },
      },
    })
    if (!bill) throw new NotFoundError('SupplierBill', input.billId)
    const tenantId = bill.supplier.tenantId
    if (!tenantId) throw new AppError('SUPPLIER_HAS_NO_COMPANY', 'This supplier has no company yet — assign it first', 422)
    if (bill.kind !== 'bill' || bill.status === 'void' || bill.status === 'draft') throw new AppError('BILL_NOT_OPEN', `Bill ${bill.billNumber} is ${bill.kind !== 'bill' ? 'a credit note' : bill.status} — its withholding cannot be changed`, 409)

    const from = toCents(bill.whtCents)
    const to = input.whtCents
    const asked = input.whtSection === undefined ? (bill.whtSection ?? bill.supplier.defaultWhtSection ?? '153_1_a') : input.whtSection
    const section = asked === 'none' || asked == null ? null : whtSectionOrNull(asked)
    const storedSection = section ?? 'none'
    if (to === from && storedSection === (bill.whtSection ?? 'none')) throw new AppError('NOTHING_TO_CHANGE', `Bill ${bill.billNumber} already carries withholding tax of ${fmtPkrCents(from)}`, 422)
    if (to > 0 && !section) throw new AppError('WHT_SECTION_REQUIRED', 'Pick the withholding section this tax is deducted under', 422)
    if (to > toCents(bill.subtotalCents)) throw new AppError('WHT_OVER_BILL', 'The withholding tax is more than the bill before sales tax', 422)
    const room = billDueCents(bill) + from
    if (to > room) {
      throw new AppError('WHT_OVER_DUE', `${bill.supplier.name} is still owed ${fmtPkrCents(billDueCents(bill))} on this bill, so at most ${fmtPkrCents(room)} can be withheld — the rest was already paid to them`, 422)
    }
    const voucher = await tx.cashVoucher.findUnique({ where: { reimbursesBillId: bill.id }, select: { id: true, number: true, status: true, amountCents: true } })
    if (voucher && to !== from && !['submitted', 'finance_approved', 'approved', 'returned'].includes(voucher.status)) {
      throw new AppError('VOUCHER_PAID', `Voucher ${voucher.number} for this bill is already ${voucher.status} — the buyer was paid back in full`, 409)
    }

    let entryId: string | null = null
    let postedOn: Date | null = null
    if (to !== from) {
      const { count } = await changedSoFarTx(tx, tenantId, bill.id)
      const label = section ? `${WHT_SECTION_LABEL[section]} ` : ''
      const args = {
        tenantId, billId: bill.id, seq: count + 1, deltaCents: to - from, userId: input.userId,
        description: `Withholding tax on bill ${bill.billNumber} (${bill.supplier.name}): ${fmtPkrCents(from)} to ${fmtPkrCents(to)} — ${input.reason}`,
        memo: `WHT ${label}on bill ${bill.billNumber}: ${fmtPkrCents(from)} to ${fmtPkrCents(to)}`,
      }
      try {
        postedOn = bill.billDate
        entryId = (await postChangeTx(tx, { ...args, entryDate: bill.billDate })).entryId
      } catch (e) {
        if (!(e instanceof AppError) || !CLOSED_CODES.includes(e.code)) throw e
        postedOn = new Date()
        entryId = (await postChangeTx(tx, { ...args, entryDate: postedOn })).entryId
      }
    }
    const next = { ...bill, whtCents: to }
    await tx.supplierBill.update({
      where: { id: bill.id },
      data: { whtCents: to, whtSection: storedSection, ...(to !== from && { whtRateBps: null }), status: settledStatus(next) as never },
    })
    let v: { id: string; number: string; fromCents: number; amountCents: number; cancelled: boolean } | null = null
    if (voucher && to !== from) {
      const due = billDueCents(next)
      if (due > 0) await tx.cashVoucher.update({ where: { id: voucher.id }, data: { amountCents: due } })
      else await tx.cashVoucher.update({ where: { id: voucher.id }, data: { status: 'cancelled', cancelledById: input.userId, cancelledAt: new Date(), cancelNote: `Bill ${bill.billNumber} owes nothing after its withholding tax was set` } })
      v = { id: voucher.id, number: voucher.number, fromCents: voucher.amountCents, amountCents: Math.max(0, due), cancelled: !(due > 0) }
    }
    return { id: bill.id, billNumber: bill.billNumber, tenantId, fromCents: from, whtCents: to, whtSection: storedSection, dueCents: billDueCents(next), status: settledStatus(next), entryId, postedOn, voucher: v }
  }, { timeout: 30_000 })
}
