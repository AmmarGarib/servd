// Record-file providers — one per record type that carries supporting
// documents (lib/recordFiles.ts is the store and the contract).
//
// Each provider applies the OWNING module's rule, imported, never retyped:
//   • its role arrays (read = the module's GET of that record, write = the
//     module's route that creates / edits it) → 403 like the module;
//   • its Module Access gate: either the central GATED_PREFIXES rule of the
//     module's own path, evaluated as if the request were to that path
//     (`gateAs`, GET for read, POST for write — so readAnyOf applies to reads
//     exactly as in the module), or the module's in-route gate
//     (moduleGateForNewRoles) → 403. /record-files is NOT a gated prefix
//     itself, so this is the ONLY gate; every provider must set one where its
//     module has one;
//   • its company scope (lib/tenantScope.ts; procurement's supplier scope) →
//     404 for a missing or foreign record. Returns the RECORD's company.
//
//   owner type      record           read                         write                          gate
//   opex_payment    OpexPayment      OPEX_TEAM                    OPEX_TEAM                      'capital' (moduleGateForNewRoles; managers too — C2)
//   supplier_bill   SupplierBill     AP_READERS                   AP_WRITERS (POST /bills)       /procurement/bills (procurement|accounting) + requireApWriterModule on write
//   goods_receipt   GoodsReceipt     PROCUREMENT_TEAM             MANAGERS (dock receive)        none (the dock page is deliberately ungated, decision 27)
//   prep_batch      PrepBatch        ALL_STAFF                    the cook who logged it, or a manager   none (as /crosschecks/prep-batches)
//   hr_document     HrDocument       HR_ADMIN                     HR_ADMIN                       /hr/documents (staff_hr)
//   fixed_asset     FixedAsset       FINANCIALS_VIEWERS           FA_WRITER_ROLES                /accounting/fixed-assets (accounting)
//                   — or an "Add existing asset" request (FixedAssetEvent kind add_existing; owner, 2026-10-21):
//                     its purchase / transfer documents sit under the request id (attach while pending) and
//                     move to the asset when the CEO approves (events.ts applyAddExisting)
//   capex_quote     CapexQuote       CAPITAL_READERS              CAPITAL_WRITERS (POST /capex/lines/:id/quotes)   /finance (capital)
//   payment         JournalEntry (a payment — accounting/paymentsRegister.ts)   PAYMENT_READERS   PAYMENT_CLASSIFIERS   /accounting/payments (accounting) + requireModule('accounting') on write
//                   — the supporting documents of a payment's tax status / reason for non-deduction (2026-10-20)
//   journal_entry   JournalEntry (a MANUAL entry, reference 'manual:…', or an inter-company transfer's, 'ic.transfer:…')   FINANCIALS_VIEWERS (GET /accounting/ledger)   JOURNAL_POSTERS   /accounting/ledger (read) · /accounting/journal (write)
//                   — the supporting documents of a manual journal entry (owner, 2026-10-20)
//
//   purchase_order  PurchaseOrder  AP_READERS + its requester / buyer   its buyer, requester, the CEO, finance (accounting)   /procurement/purchase-orders (procurement; reads + accounting) — the supplier's invoice (owner, 2026-11-05)
//   rider_document  Rider          MANAGERS (riders admin)      MANAGERS (riders admin)        /riders (riders) — private rider documents (CNIC, licence, bike papers; owner C16, 2026-10-27); rider tokens never reach /record-files
//   intern_document Intern         HR (HR_ADMIN + staff_hr)     HR (HR_ADMIN + staff_hr)       /hr/interns (staff_hr) — an intern's documents (CNIC / B-form, student card, NOC, CV; owner, 2026-11-06)
//
// The Purchase-order screen's "Attachment URL" is the SUPPLIER BILL form's
// (POST /procurement/bills stores attachmentUrl on SupplierBill), hence
// 'supplier_bill'.

import type { FastifyRequest } from 'fastify'
import type { UserRole } from '@prisma/client'
import { prisma, serviceClient } from '../../lib/prisma.js'
import { ForbiddenError, NotFoundError } from '../../lib/errors.js'
import { scopeTenantWhere, type TenantIdWhere } from '../../lib/tenantScope.js'
import { enforceModuleAccess } from '../../lib/moduleAccess.js'
import { registerRecordFileProvider, type RecordFileMode, type RecordFileProvider } from '../../lib/recordFiles.js'
import { ALL_STAFF, FINANCIALS_VIEWERS, MANAGERS, PROCUREMENT_TEAM } from '../auth/middleware.js'
import { moduleGateForNewRoles } from '../opex/moduleGate.js'
import { OPEX_TEAM } from '../opex/routes.js'
import { AP_READERS, AP_WRITERS, requireApWriterModule } from '../procurement/routes.js'
import { supplierScopeWhere } from '../procurement/scope.js'
import { HR_ADMIN } from '../hr/routes.js'
import { FA_WRITER_ROLES } from '../fixedAssets/events.js'
import { CAPITAL_READERS, CAPITAL_WRITERS } from '../financePlanning/routes.js'
import { PAYMENT_READERS, PAYMENT_CLASSIFIERS } from '../accounting/paymentsRoutes.js'
import { isPaymentEntry } from '../accounting/paymentsRegister.js'
import { JOURNAL_POSTERS } from '../accounting/routes.js'
import { MANUAL_PREFIX } from '../accounting/manualJournal.js'

export const RECORD_OWNER = {
  opex_payment: 'opex_payment',
  supplier_bill: 'supplier_bill',
  goods_receipt: 'goods_receipt',
  prep_batch: 'prep_batch',
  hr_document: 'hr_document',
  fixed_asset: 'fixed_asset',
  capex_quote: 'capex_quote',
  payment: 'payment',
  journal_entry: 'journal_entry',
  rider_document: 'rider_document',
  purchase_order: 'purchase_order',
  intern_document: 'intern_document',
} as const

/** 403 unless the caller's role is in the module's array for this mode. */
function assertRole(req: FastifyRequest, roles: readonly string[], label: string): void {
  if (!roles.includes(req.staffUser!.role)) throw new ForbiddenError(`Your role cannot open the files of this ${label}`)
}

/** The central Module Access rule of the module's own API path, as if the request went there. */
async function gateAs(req: FastifyRequest, path: string, mode: RecordFileMode): Promise<void> {
  const su = req.staffUser!
  const u = await serviceClient.user.findUnique({ where: { id: su.id }, select: { moduleAllow: true, moduleDeny: true } })
  await enforceModuleAccess(`/api/v1${path}`, {
    role: su.role as UserRole, moduleAllow: u?.moduleAllow ?? [], moduleDeny: u?.moduleDeny ?? [],
  }, mode === 'read' ? 'GET' : 'POST')
}

/** The ids a scope `where` admits (empty = deny). */
function idsOf(where: TenantIdWhere): string[] {
  return typeof where.tenantId === 'string' ? [where.tenantId] : where.tenantId.in
}
const scopeMode = (mode: RecordFileMode): 'read' | 'write' => (mode === 'read' ? 'read' : 'write')

const opexGate = moduleGateForNewRoles(['capital'])

const opexPayment: RecordFileProvider = {
  ownerType: RECORD_OWNER.opex_payment,
  label: 'OpEx payment',
  allowOffice: false,
  auditCategory: 'accounting',
  fileStem: 'opex-receipt',
  async resolve(req, ownerId, mode) {
    assertRole(req, OPEX_TEAM, this.label)
    await opexGate(req)
    const p = await prisma.opexPayment.findFirst({
      where: { id: ownerId, line: { category: { deletedAt: null, ...(await scopeTenantWhere(req, scopeMode(mode))) } } },
      select: { line: { select: { category: { select: { tenantId: true } } } } },
    })
    const tenantId = p?.line.category.tenantId
    if (!tenantId) throw new NotFoundError('OpexPayment', ownerId)
    return { tenantId }
  },
}

const supplierBill: RecordFileProvider = {
  ownerType: RECORD_OWNER.supplier_bill,
  label: 'supplier bill',
  allowOffice: true,
  auditCategory: 'accounting',
  fileStem: 'supplier-bill',
  async resolve(req, ownerId, mode) {
    assertRole(req, mode === 'read' ? AP_READERS : AP_WRITERS, this.label)
    await gateAs(req, '/procurement/bills', mode)
    // As POST /bills: finance with 'accounting', every other role 'procurement'.
    if (mode !== 'read') await requireApWriterModule(req)
    const bill = await prisma.supplierBill.findFirst({
      where: { id: ownerId, supplier: await supplierScopeWhere(req, scopeMode(mode)) },
      select: { supplier: { select: { tenantId: true } } },
    })
    // A bill is always of a company's supplier (createBill refuses a company-less one).
    const tenantId = bill?.supplier.tenantId
    if (!tenantId) throw new NotFoundError('SupplierBill', ownerId)
    return { tenantId }
  },
}

const goodsReceipt: RecordFileProvider = {
  ownerType: RECORD_OWNER.goods_receipt,
  label: 'goods receipt',
  allowOffice: false,
  auditCategory: 'identity',
  fileStem: 'dock-photo',
  async resolve(req, ownerId, mode) {
    // Finance bills against the receipt, so it opens the dock photos too (read only).
    assertRole(req, mode === 'read' ? [...PROCUREMENT_TEAM, 'finance'] : MANAGERS, this.label)
    const ids = idsOf(await scopeTenantWhere(req, scopeMode(mode)))
    const r = await prisma.goodsReceipt.findFirst({ where: { id: ownerId }, select: { tenantId: true, supplierId: true } })
    // Every new receipt carries its company; an old one falls back to its supplier's.
    const tenantId = r
      ? (r.tenantId ?? (await prisma.supplier.findUnique({ where: { id: r.supplierId }, select: { tenantId: true } }))?.tenantId ?? null)
      : null
    if (!tenantId || !ids.includes(tenantId)) throw new NotFoundError('GoodsReceipt', ownerId)
    return { tenantId }
  },
}

const prepBatch: RecordFileProvider = {
  ownerType: RECORD_OWNER.prep_batch,
  label: 'prep batch',
  allowOffice: false,
  auditCategory: 'identity',
  fileStem: 'prep-photo',
  async resolve(req, ownerId, mode) {
    assertRole(req, ALL_STAFF, this.label)
    const b = await prisma.prepBatch.findFirst({
      where: { id: ownerId, ...(await scopeTenantWhere(req, scopeMode(mode))) },
      select: { tenantId: true, staffId: true },
    })
    if (!b?.tenantId) throw new NotFoundError('PrepBatch', ownerId)
    // Anyone may log a prep; only the cook who logged it, or a manager, adds its photos.
    if (mode === 'write' && b.staffId !== req.staffUser!.id && !(MANAGERS as string[]).includes(req.staffUser!.role)) {
      throw new ForbiddenError('Only the person who logged this prep, or a manager, can add its photos')
    }
    return { tenantId: b.tenantId }
  },
}

const hrDocument: RecordFileProvider = {
  ownerType: RECORD_OWNER.hr_document,
  label: 'HR document',
  allowOffice: true,
  auditCategory: 'identity',
  fileStem: 'hr-document',
  async resolve(req, ownerId, mode) {
    assertRole(req, HR_ADMIN, this.label)
    await gateAs(req, '/hr/documents', mode)
    const d = await prisma.hrDocument.findFirst({
      where: { id: ownerId, ...(await scopeTenantWhere(req, scopeMode(mode))) },
      select: { tenantId: true },
    })
    if (!d) throw new NotFoundError('HrDocument', ownerId)
    return { tenantId: d.tenantId }
  },
}

const fixedAsset: RecordFileProvider = {
  ownerType: RECORD_OWNER.fixed_asset,
  label: 'fixed asset',
  allowOffice: true,
  auditCategory: 'accounting',
  fileStem: 'asset-document',
  async resolve(req, ownerId, mode) {
    assertRole(req, mode === 'read' ? FINANCIALS_VIEWERS : FA_WRITER_ROLES, this.label)
    await gateAs(req, '/accounting/fixed-assets', mode)
    const scope = await scopeTenantWhere(req, scopeMode(mode))
    const a = await prisma.fixedAsset.findFirst({ where: { id: ownerId, ...scope }, select: { tenantId: true } })
    if (a) return { tenantId: a.tenantId }
    // An "Add existing asset" request: attach only while it waits for the CEO.
    const ev = await prisma.fixedAssetEvent.findFirst({
      where: { id: ownerId, kind: 'add_existing', ...(mode === 'read' ? {} : { status: 'pending' }), ...scope },
      select: { tenantId: true },
    })
    if (!ev) throw new NotFoundError('FixedAsset', ownerId)
    return { tenantId: ev.tenantId }
  },
}

const capexQuote: RecordFileProvider = {
  ownerType: RECORD_OWNER.capex_quote,
  label: 'CapEx quote',
  allowOffice: true,
  auditCategory: 'accounting',
  fileStem: 'capex-quote',
  async resolve(req, ownerId, mode) {
    assertRole(req, mode === 'read' ? CAPITAL_READERS : CAPITAL_WRITERS, this.label)
    await gateAs(req, '/finance/capex/quotes', mode)
    const q = await prisma.capexQuote.findFirst({
      where: { id: ownerId, line: { project: { deletedAt: null, ...(await scopeTenantWhere(req, scopeMode(mode))) } } },
      select: { line: { select: { project: { select: { tenantId: true } } } } },
    })
    const tenantId = q?.line.project.tenantId
    if (!tenantId) throw new NotFoundError('CapexQuote', ownerId)
    return { tenantId }
  },
}

const payment: RecordFileProvider = {
  ownerType: RECORD_OWNER.payment,
  label: 'payment',
  allowOffice: true,
  auditCategory: 'accounting',
  fileStem: 'payment-document',
  async resolve(req, ownerId, mode) {
    assertRole(req, mode === 'read' ? PAYMENT_READERS : PAYMENT_CLASSIFIERS, this.label)
    // As PUT /accounting/payments/:id/classification: the 'accounting' module (the CEO always).
    await gateAs(req, '/accounting/payments', mode)
    const ids = idsOf(await scopeTenantWhere(req, scopeMode(mode)))
    const e = await prisma.journalEntry.findFirst({ where: { id: ownerId, tenantId: { in: ids } }, select: { tenantId: true } })
    if (!e?.tenantId || !(await isPaymentEntry(prisma, e.tenantId, ownerId))) throw new NotFoundError('Payment', ownerId)
    return { tenantId: e.tenantId }
  },
}

const journalEntry: RecordFileProvider = {
  ownerType: RECORD_OWNER.journal_entry,
  label: 'journal entry',
  allowOffice: true,
  auditCategory: 'accounting',
  fileStem: 'journal-document',
  async resolve(req, ownerId, mode) {
    // Read as the ledger (GET /accounting/ledger); attach as the journal's own posters (POST /accounting/journal).
    assertRole(req, mode === 'read' ? FINANCIALS_VIEWERS : JOURNAL_POSTERS, this.label)
    await gateAs(req, mode === 'read' ? '/accounting/ledger' : '/accounting/journal', mode)
    const ids = idsOf(await scopeTenantWhere(req, scopeMode(mode)))
    const e = await prisma.journalEntry.findFirst({
      // A manual entry, or an inter-company transfer's entry in THIS company (owner, 2026-12-10: "Need to attach
      // supporting in this entry" — a settlement through accounts). Every other system entry keeps its own document.
      where: { id: ownerId, tenantId: { in: ids }, OR: [{ reference: { startsWith: MANUAL_PREFIX } }, { reference: { startsWith: 'ic.transfer:' } }] },
      select: { tenantId: true },
    })
    if (!e?.tenantId) throw new NotFoundError('JournalEntry', ownerId)
    return { tenantId: e.tenantId }
  },
}

const riderDocument: RecordFileProvider = {
  ownerType: RECORD_OWNER.rider_document,
  label: 'rider document',
  allowOffice: false, // images + PDF only
  auditCategory: 'identity',
  fileStem: 'rider-document',
  async resolve(req, ownerId, mode) {
    // The roles that manage the roster (modules/riders/routes.ts) and its 'riders' module gate.
    assertRole(req, MANAGERS, this.label)
    await gateAs(req, '/riders', mode)
    const r = await prisma.rider.findFirst({
      where: { id: ownerId, deletedAt: null, ...(await scopeTenantWhere(req, scopeMode(mode))) },
      select: { tenantId: true },
    })
    // A rider always belongs to a company for this purpose; a company-less legacy row is not reachable.
    if (!r?.tenantId) throw new NotFoundError('Rider', ownerId)
    return { tenantId: r.tenantId }
  },
}

// The supplier's invoice / bill on a purchase order (owner, 2026-11-05: "Buyer buys, uploads the supplier's
// invoice/bill"; procurement/poWorkflow.ts). Read: the PO readers (AP_READERS — procurement team + finance) of the
// PO's company, and its own requester / buyer. Attach: the PO's buyer, its requester, the CEO, or finance holding
// 'accounting'. Module gate: /procurement/purchase-orders (procurement; reads admit accounting). Foreign → 404.
const purchaseOrder: RecordFileProvider = {
  ownerType: RECORD_OWNER.purchase_order,
  label: 'purchase order',
  allowOffice: true,
  auditCategory: 'accounting',
  fileStem: 'supplier-invoice',
  async resolve(req, ownerId, mode) {
    const su = req.staffUser!
    const po = await prisma.purchaseOrder.findFirst({
      where: { id: ownerId, supplier: await supplierScopeWhere(req, scopeMode(mode)) },
      select: { createdBy: true, buyerUserId: true, supplier: { select: { tenantId: true } } },
    })
    const tenantId = po?.supplier.tenantId
    if (!po || !tenantId) throw new NotFoundError('PurchaseOrder', ownerId)
    const own = po.createdBy === su.id || po.buyerUserId === su.id
    if (mode === 'read') {
      if (!own) assertRole(req, AP_READERS, this.label)
      await gateAs(req, '/procurement/purchase-orders', mode)
      return { tenantId }
    }
    if (su.role === 'finance') {
      await gateAs(req, '/procurement/bills', mode)
      await requireApWriterModule(req)
      return { tenantId }
    }
    if (su.role !== 'admin' && !own) throw new ForbiddenError("Only this PO's buyer, its requester, finance or the CEO attach its invoice")
    await gateAs(req, '/procurement/purchase-orders', mode)
    return { tenantId }
  },
  // A wrong invoice file may be taken off (owner, 2026-11-23) only while the PO is still being bought — before the
  // buyer marks it completed — by whoever attached it or the CEO, and only a file attached since the PO's last GRN
  // (an earlier GRN's invoice is that GRN's evidence and stays).
  async removable(req, ownerId, tenantId, files) {
    const su = req.staffUser!
    const po = await prisma.purchaseOrder.findFirst({ where: { id: ownerId, supplier: { tenantId } }, select: { status: true } })
    if (!po || !['draft', 'pending_approval', 'approved', 'sent', 'partial'].includes(po.status)) return new Set()
    const lastGrn = await prisma.goodsReceipt.findFirst({ where: { poId: ownerId, grnNumber: { not: null }, NOT: { grnStatus: 'undone' } }, orderBy: { receivedAt: 'desc' }, select: { receivedAt: true } })
    return new Set(files
      .filter((f) => (su.role === 'admin' || f.uploadedById === su.id) && (!lastGrn || f.createdAt > lastGrn.receivedAt))
      .map((f) => f.id))
  },
}

const internDocument: RecordFileProvider = {
  ownerType: RECORD_OWNER.intern_document,
  label: 'intern',
  allowOffice: true,
  auditCategory: 'identity',
  fileStem: 'intern-document',
  async resolve(req, ownerId, mode) {
    assertRole(req, HR_ADMIN, this.label)
    await gateAs(req, '/hr/interns', mode)
    const i = await prisma.intern.findFirst({
      where: { id: ownerId, ...(await scopeTenantWhere(req, scopeMode(mode))) },
      select: { tenantId: true },
    })
    if (!i) throw new NotFoundError('Intern', ownerId)
    return { tenantId: i.tenantId }
  },
}

/** Registered once, at import (routes.ts imports this file). */
for (const p of [opexPayment, supplierBill, goodsReceipt, prepBatch, hrDocument, fixedAsset, capexQuote, payment, journalEntry, riderDocument, purchaseOrder, internDocument]) registerRecordFileProvider(p)
