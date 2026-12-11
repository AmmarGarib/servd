// Events (owner, 2026-12-10: "an events section. Where I can select relevant PO and expenses to log as event
// expenditure and then end of event can log sales. So we see if event was profitable or not").
//
// A LABEL + REPORT ONLY. Nothing here posts, re-dates or changes a PO, a voucher or the ledger, and no ledger report
// reads it: the costs are booked where they always are (the PO's bill, the voucher's pay), and event sales rung on the
// till are booked by the till. The sales figure typed here is the event's own number for this page.
//
//   GET    /business-events?status=            the companies in view, each with cost / sales / profit
//   POST   /business-events                    {name, startDate, endDate?, venue?, conceptId?, notes?} → the ACTIVE company
//   GET    /business-events/:id                the event, its costs (amounts read LIVE from the documents) and the result
//   PATCH  /business-events/:id                name / dates / venue / brand / notes (not a cancelled event)
//   GET    /business-events/:id/candidates?kind=purchase_order|cash_voucher&q=   documents of the EVENT's company not on any event
//   POST   /business-events/:id/costs          {kind, refId} | {kind:'manual', description, amountCents}
//   DELETE /business-events/:id/costs/:costId  takes the line off the event (the document itself is untouched)
//   POST   /business-events/:id/close          {salesCents?, salesNote?} — sales NOT rung on an event shift, EXCLUDING sales tax
//
// Since 2026-12-11 (owner: "add functionality to POS to open up event shift … when adding PO, select what the PO is
// being added for"): a till drawer opened as an EVENT shift (Shift.businessEventId, POST /pos/shifts/open) — its completed
// bills are the event's till sales (tillSalesOf: total − sales tax − tips), added to the typed figure; a PO names what it
// is for on its own form (purpose operations | event + forDate; procurement routes call attachPoToEvent).
//   POST   /business-events/:id/reopen | /cancel {reason ≥10}
//
// Company: an event belongs to ONE company (tenantId); another company's event is 404; a PO (its supplier's company)
// or voucher of another company is 404 on link. A document sits on ONE event (409 ALREADY_ON_EVENT). A cash voucher
// that belongs to a PO (its advance or pay-back) is never linked on its own — link the PO (422 VOUCHER_BELONGS_TO_PO),
// so the same money is never counted twice. A cancelled PO and a rejected / cancelled / voided voucher count as 0.
// Who: the buying team and managers (module procurement) and finance (module accounting) — GATED_PREFIXES.
import type { FastifyInstance, FastifyRequest } from 'fastify'
import type { Prisma, UserRole } from '@prisma/client'
import { z } from 'zod'
import { prisma } from '../../lib/prisma.js'
import { requireAuth, PROCUREMENT_TEAM } from '../auth/middleware.js'
import { AppError, NotFoundError } from '../../lib/errors.js'
import { audit } from '../../lib/audit.js'
import { resolveTenantScope, scopeTenantWhere, assertConceptOwned } from '../../lib/tenantScope.js'
import { activeTenantOr422 } from '../procurement/scope.js'
import { toCents, zMoneyCents } from '../../lib/money.js'
import { fmtPktDate } from '../accounting/dates.js'

const EVENT_ROLES = [...PROCUREMENT_TEAM, 'finance'] as UserRole[]
const KINDS = ['purchase_order', 'cash_voucher', 'manual', 'leftover'] as const
const DEAD_VOUCHER = ['rejected', 'cancelled', 'voided']
const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use a date like 2026-12-31')
const asDate = (d: string) => new Date(`${d}T00:00:00.000Z`)
const iso = (d: Date | null) => (d ? d.toISOString().slice(0, 10) : null)

type CostRow = { id: string; kind: string; refId: string | null; description: string | null; amountCents: bigint | number; createdAt: Date }
type Line = { id: string; kind: string; refId: string | null; label: string; detail: string | null; status: string | null; amountCents: number; counted: boolean; link: string | null; date: string | null }

/** The event's lines with what each is worth NOW, read inside the event's company. */
async function linesOf(tenantId: string, costs: CostRow[]): Promise<Line[]> {
  const poIds = costs.filter((c) => c.kind === 'purchase_order' && c.refId).map((c) => c.refId!)
  const cvIds = costs.filter((c) => c.kind === 'cash_voucher' && c.refId).map((c) => c.refId!)
  const [pos, cvs] = await Promise.all([
    poIds.length ? prisma.purchaseOrder.findMany({
      where: { id: { in: poIds }, supplier: { tenantId } },
      select: { id: true, reference: true, status: true, totalCents: true, orderDate: true, supplier: { select: { name: true } } },
    }) : [],
    cvIds.length ? prisma.cashVoucher.findMany({
      where: { id: { in: cvIds }, tenantId },
      select: { id: true, number: true, status: true, amountCents: true, purpose: true, payeeName: true, createdAt: true },
    }) : [],
  ])
  const poBy = new Map(pos.map((p) => [p.id, p])); const cvBy = new Map(cvs.map((v) => [v.id, v]))
  return costs.map((c): Line => {
    if (c.kind === 'purchase_order') {
      const p = c.refId ? poBy.get(c.refId) : undefined
      if (!p) return { id: c.id, kind: c.kind, refId: c.refId, label: 'Purchase order (no longer found)', detail: null, status: null, amountCents: 0, counted: false, link: null, date: null }
      const counted = p.status !== 'cancelled'
      return { id: c.id, kind: c.kind, refId: p.id, label: p.reference ?? 'Purchase order', detail: p.supplier?.name ?? null, status: p.status, amountCents: counted ? toCents(p.totalCents) : 0, counted, link: `/procurement?tab=pos&po=${p.id}`, date: iso(p.orderDate) }
    }
    if (c.kind === 'cash_voucher') {
      const v = c.refId ? cvBy.get(c.refId) : undefined
      if (!v) return { id: c.id, kind: c.kind, refId: c.refId, label: 'Cash voucher (no longer found)', detail: null, status: null, amountCents: 0, counted: false, link: null, date: null }
      const counted = !DEAD_VOUCHER.includes(v.status)
      return { id: c.id, kind: c.kind, refId: v.id, label: v.number, detail: [v.purpose, v.payeeName].filter(Boolean).join(' — ') || null, status: v.status, amountCents: counted ? v.amountCents : 0, counted, link: `/finance/cash-vouchers?id=${v.id}`, date: iso(v.createdAt) }
    }
    if (c.kind === 'leftover') return { id: c.id, kind: 'leftover', refId: null, label: c.description ?? 'Leftover stock', detail: null, status: null, amountCents: toCents(c.amountCents), counted: true, link: null, date: iso(c.createdAt) }
    return { id: c.id, kind: 'manual', refId: null, label: c.description ?? 'Other cost', detail: null, status: null, amountCents: toCents(c.amountCents), counted: true, link: null, date: iso(c.createdAt) }
  })
}

/** What the till rang on an event's shifts (owner, 2026-12-11): completed bills on drawers opened for the event,
 *  before sales tax and without tips. Read inside the event's company. */
export async function tillSalesOf(tenantId: string, eventIds: string[]): Promise<Map<string, { cents: number; bills: number; shifts: number }>> {
  const out = new Map<string, { cents: number; bills: number; shifts: number }>()
  if (!eventIds.length) return out
  const shifts = await prisma.shift.findMany({ where: { tenantId, businessEventId: { in: eventIds } }, select: { id: true, businessEventId: true } })
  const evOf = new Map(shifts.map((x) => [x.id, x.businessEventId!]))
  for (const x of shifts) { const r = out.get(x.businessEventId!) ?? { cents: 0, bills: 0, shifts: 0 }; r.shifts += 1; out.set(x.businessEventId!, r) }
  if (!shifts.length) return out
  const rows = await prisma.order.groupBy({
    by: ['shiftId'], where: { shiftId: { in: shifts.map((x) => x.id) }, status: 'completed', concept: { tenantId } },
    _sum: { totalCents: true, taxCents: true, tipCents: true }, _count: { _all: true },
  })
  for (const r of rows) {
    const ev = r.shiftId ? evOf.get(r.shiftId) : undefined
    if (!ev) continue
    const t = out.get(ev)!
    t.cents += (r._sum.totalCents ?? 0) - (r._sum.taxCents ?? 0) - (r._sum.tipCents ?? 0)
    t.bills += r._count._all
  }
  return out
}

/** A multi-day event's till sales day by day (Karachi days), from its event shifts. */
export async function tillDaysOf(tenantId: string, eventId: string): Promise<Array<{ date: string; cents: number; bills: number }>> {
  const shifts = await prisma.shift.findMany({ where: { tenantId, businessEventId: eventId }, select: { id: true } })
  if (!shifts.length) return []
  const orders = await prisma.order.findMany({
    where: { shiftId: { in: shifts.map((x) => x.id) }, status: 'completed', concept: { tenantId } },
    select: { placedAt: true, totalCents: true, taxCents: true, tipCents: true }, take: 20000,
  })
  const by = new Map<string, { cents: number; bills: number }>()
  for (const o of orders) {
    const d = fmtPktDate(o.placedAt); const r = by.get(d) ?? { cents: 0, bills: 0 }
    r.cents += o.totalCents - o.taxCents - o.tipCents; r.bills += 1; by.set(d, r)
  }
  return [...by.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([date, r]) => ({ date, ...r }))
}

/** Put a PO on an event (the PO form's "this purchase is for an event"; the same rule as POST /:id/costs). */
export async function attachPoToEvent(a: { tenantId: string; eventId: string; poId: string; userId: string }): Promise<void> {
  const ev = await prisma.businessEvent.findFirst({ where: { id: a.eventId, tenantId: a.tenantId }, select: { id: true, status: true } })
  if (!ev) throw new NotFoundError('Event', a.eventId)
  if (ev.status !== 'open') throw new AppError('EVENT_NOT_OPEN', 'That event is closed — reopen it, or pick another', 409)
  const dup = await prisma.businessEventCost.findFirst({ where: { kind: 'purchase_order', refId: a.poId }, select: { id: true, eventId: true } })
  if (dup?.eventId === ev.id) return
  if (dup) await prisma.businessEventCost.delete({ where: { id: dup.id } })
  await prisma.businessEventCost.create({ data: { tenantId: a.tenantId, eventId: ev.id, kind: 'purchase_order', refId: a.poId, addedById: a.userId } })
}
/** Take a PO off whatever event it is on (the PO form's "regular business operations"). */
export async function detachPoFromEvents(tenantId: string, poId: string): Promise<void> {
  await prisma.businessEventCost.deleteMany({ where: { tenantId, kind: 'purchase_order', refId: poId } })
}
/** The event each PO is on, for the PO list and detail. */
export async function eventsOfPos(poIds: string[]): Promise<Map<string, { id: string; name: string }>> {
  if (!poIds.length) return new Map()
  const rows = await prisma.businessEventCost.findMany({ where: { kind: 'purchase_order', refId: { in: poIds } }, select: { refId: true, event: { select: { id: true, name: true } } } })
  return new Map(rows.map((r) => [r.refId!, r.event]))
}

const resultOf = (lines: Line[], typedCents: number | null, till?: { cents: number; bills: number; shifts: number }) => {
  const tillSalesCents = till?.cents ?? 0
  const salesCents = typedCents == null && !till?.shifts ? null : (typedCents ?? 0) + tillSalesCents
  // Cost = what was spent − the value of stock left over at the end (owner, 2026-12-11).
  const leftoverCents = lines.filter((l) => l.kind === 'leftover').reduce((t, l) => t + l.amountCents, 0)
  const spentCents = lines.filter((l) => l.kind !== 'leftover').reduce((t, l) => t + l.amountCents, 0)
  const costCents = spentCents - leftoverCents
  const profitCents = salesCents == null ? null : salesCents - costCents
  return { costCents, spentCents, leftoverCents, salesCents, tillSalesCents, tillBills: till?.bills ?? 0, eventShifts: till?.shifts ?? 0, otherSalesCents: typedCents, profitCents, marginPct: salesCents && profitCents != null ? Math.round((profitCents / salesCents) * 1000) / 10 : null }
}

export async function eventRoutes(fastify: FastifyInstance) {
  const auth = { preHandler: requireAuth(...EVENT_ROLES) }

  async function eventOf(req: FastifyRequest, id: string, mode: 'read' | 'write') {
    const ev = await prisma.businessEvent.findFirst({ where: { id, ...(await scopeTenantWhere(req, mode)) } })
    if (!ev) throw new NotFoundError('Event', id)
    return ev
  }
  const shape = (ev: Awaited<ReturnType<typeof eventOf>>) => ({
    id: ev.id, tenantId: ev.tenantId, conceptId: ev.conceptId, name: ev.name, venue: ev.venue, notes: ev.notes, status: ev.status,
    startDate: iso(ev.startDate), endDate: iso(ev.endDate), salesNote: ev.salesNote, closedAt: ev.closedAt,
  })
  const who = (req: FastifyRequest) => ({ userId: req.staffUser!.id, userEmail: req.staffUser!.email ?? null })

  fastify.get<{ Querystring: { status?: string } }>('/', auth, async (req) => {
    const { tenantIds } = await resolveTenantScope(req)
    const status = ['open', 'closed', 'cancelled'].includes(req.query.status ?? '') ? req.query.status : undefined
    const events = await prisma.businessEvent.findMany({
      where: { tenantId: { in: tenantIds }, ...(status && { status }) },
      include: { costs: true }, orderBy: [{ startDate: 'desc' }, { createdAt: 'desc' }], take: 300,
    })
    const out = []
    const tills = new Map<string, Awaited<ReturnType<typeof tillSalesOf>>>()
    for (const t of new Set(events.map((e) => e.tenantId))) tills.set(t, await tillSalesOf(t, events.filter((e) => e.tenantId === t).map((e) => e.id)))
    for (const ev of events) {
      const lines = await linesOf(ev.tenantId, ev.costs)
      out.push({ ...shape(ev), lineCount: lines.length, ...resultOf(lines, ev.salesCents == null ? null : toCents(ev.salesCents), tills.get(ev.tenantId)?.get(ev.id)) })
    }
    return out
  })

  const createBody = z.object({
    name: z.string().trim().min(2).max(120), startDate: day, endDate: day.nullish(),
    venue: z.string().trim().max(160).nullish(), conceptId: z.string().min(1).max(64).nullish(), notes: z.string().trim().max(1000).nullish(),
  })
  const checkDates = (start: string, end?: string | null) => {
    if (end && end < start) throw new AppError('END_BEFORE_START', 'The end date is before the start date', 422)
  }

  fastify.post('/', auth, async (req, reply) => {
    const b = createBody.parse(req.body ?? {})
    const tenantId = activeTenantOr422(req, null)
    checkDates(b.startDate, b.endDate)
    if (b.conceptId) {
      await assertConceptOwned(req, b.conceptId, 'create')
      const c = await prisma.concept.findFirst({ where: { id: b.conceptId, tenantId }, select: { id: true } })
      if (!c) throw new AppError('BRAND_NOT_IN_COMPANY', 'That brand is not in this company', 422)
    }
    const ev = await prisma.businessEvent.create({
      data: { tenantId, name: b.name, startDate: asDate(b.startDate), endDate: b.endDate ? asDate(b.endDate) : null, venue: b.venue || null, conceptId: b.conceptId || null, notes: b.notes || null, createdById: req.staffUser!.id },
    })
    await audit({ category: 'accounting', action: 'event.create', entity: 'BusinessEvent', entityId: ev.id, tenantId, ...who(req), after: { name: ev.name, startDate: b.startDate } })
    return reply.status(201).send(shape(ev))
  })

  fastify.get<{ Params: { id: string } }>('/:id', auth, async (req) => {
    const ev = await eventOf(req, req.params.id, 'read')
    const costs = await prisma.businessEventCost.findMany({ where: { eventId: ev.id, tenantId: ev.tenantId }, orderBy: { createdAt: 'asc' } })
    const lines = await linesOf(ev.tenantId, costs)
    const till = (await tillSalesOf(ev.tenantId, [ev.id])).get(ev.id)
    return { ...shape(ev), lines, days: await tillDaysOf(ev.tenantId, ev.id), ...resultOf(lines, ev.salesCents == null ? null : toCents(ev.salesCents), till) }
  })

  // What the event's POs bought, line by line — for "log leftover stock" (quantity left × the rate paid).
  fastify.get<{ Params: { id: string } }>('/:id/po-items', auth, async (req) => {
    const ev = await eventOf(req, req.params.id, 'read')
    const costs = await prisma.businessEventCost.findMany({ where: { eventId: ev.id, tenantId: ev.tenantId, kind: 'purchase_order' }, select: { refId: true } })
    const poIds = costs.map((c) => c.refId).filter((x): x is string => !!x)
    if (!poIds.length) return []
    const rows = await prisma.purchaseOrderLine.findMany({
      where: { purchaseOrderId: { in: poIds }, purchaseOrder: { supplier: { tenantId: ev.tenantId }, status: { not: 'cancelled' } } },
      select: { id: true, quantityOrdered: true, unitCostCents: true, orderUnit: true, orderUnitFactor: true, orderUnitCostCents: true, inventoryItem: { select: { name: true, unit: true } }, purchaseOrder: { select: { reference: true } } },
    })
    return rows.map((l) => {
      const inOrderUnit = !!l.orderUnit && l.orderUnitCostCents != null && l.orderUnitFactor > 0
      return {
        id: l.id, name: l.inventoryItem.name, po: l.purchaseOrder.reference,
        unit: inOrderUnit ? l.orderUnit! : l.inventoryItem.unit,
        quantity: inOrderUnit ? Math.round((l.quantityOrdered / l.orderUnitFactor) * 1000) / 1000 : l.quantityOrdered,
        rateCents: inOrderUnit ? l.orderUnitCostCents! : l.unitCostCents,
      }
    })
  })

  fastify.patch<{ Params: { id: string } }>('/:id', auth, async (req) => {
    const b = createBody.partial().parse(req.body ?? {})
    const ev = await eventOf(req, req.params.id, 'write')
    if (ev.status === 'cancelled') throw new AppError('EVENT_CANCELLED', 'This event is cancelled', 409)
    const start = b.startDate ?? iso(ev.startDate)!
    const end = b.endDate === undefined ? iso(ev.endDate) : b.endDate
    checkDates(start, end)
    if (b.conceptId) {
      const c = await prisma.concept.findFirst({ where: { id: b.conceptId, tenantId: ev.tenantId }, select: { id: true } })
      if (!c) throw new AppError('BRAND_NOT_IN_COMPANY', 'That brand is not in this event\'s company', 422)
    }
    const updated = await prisma.businessEvent.update({
      where: { id: ev.id },
      data: {
        ...(b.name !== undefined && { name: b.name }), ...(b.startDate !== undefined && { startDate: asDate(b.startDate) }),
        ...(b.endDate !== undefined && { endDate: b.endDate ? asDate(b.endDate) : null }), ...(b.venue !== undefined && { venue: b.venue || null }),
        ...(b.conceptId !== undefined && { conceptId: b.conceptId || null }), ...(b.notes !== undefined && { notes: b.notes || null }),
      },
    })
    await audit({ category: 'accounting', action: 'event.update', entity: 'BusinessEvent', entityId: ev.id, tenantId: ev.tenantId, ...who(req), after: b as Prisma.InputJsonValue })
    return shape(updated)
  })

  fastify.get<{ Params: { id: string }; Querystring: { kind?: string; q?: string } }>('/:id/candidates', auth, async (req) => {
    const ev = await eventOf(req, req.params.id, 'read')
    const q = (req.query.q ?? '').trim().slice(0, 80)
    const kind = req.query.kind === 'cash_voucher' ? 'cash_voucher' : 'purchase_order'
    const taken = (await prisma.businessEventCost.findMany({ where: { kind, refId: { not: null }, tenantId: ev.tenantId }, select: { refId: true } })).map((r) => r.refId!)
    if (kind === 'purchase_order') {
      const rows = await prisma.purchaseOrder.findMany({
        where: {
          supplier: { tenantId: ev.tenantId }, status: { not: 'cancelled' }, id: { notIn: taken },
          ...(q && { OR: [{ reference: { contains: q, mode: 'insensitive' } }, { supplier: { name: { contains: q, mode: 'insensitive' } } }, { notes: { contains: q, mode: 'insensitive' } }] }),
        },
        select: { id: true, reference: true, status: true, totalCents: true, orderDate: true, supplier: { select: { name: true } } },
        orderBy: { orderDate: 'desc' }, take: 60,
      })
      return rows.map((p) => ({ id: p.id, label: p.reference ?? 'Purchase order', detail: p.supplier?.name ?? null, status: p.status, amountCents: toCents(p.totalCents), date: iso(p.orderDate) }))
    }
    const rows = await prisma.cashVoucher.findMany({
      where: {
        tenantId: ev.tenantId, purchaseOrderId: null, reimbursesBillId: null, voidedBillId: null, status: { notIn: DEAD_VOUCHER as never }, id: { notIn: taken },
        ...(q && { OR: [{ number: { contains: q, mode: 'insensitive' } }, { purpose: { contains: q, mode: 'insensitive' } }, { payeeName: { contains: q, mode: 'insensitive' } }] }),
      },
      select: { id: true, number: true, status: true, amountCents: true, purpose: true, payeeName: true, createdAt: true },
      orderBy: { createdAt: 'desc' }, take: 60,
    })
    return rows.map((v) => ({ id: v.id, label: v.number, detail: [v.purpose, v.payeeName].filter(Boolean).join(' — ') || null, status: v.status, amountCents: v.amountCents, date: iso(v.createdAt) }))
  })

  const costBody = z.discriminatedUnion('kind', [
    z.object({ kind: z.literal('purchase_order'), refId: z.string().min(1).max(64) }),
    z.object({ kind: z.literal('cash_voucher'), refId: z.string().min(1).max(64) }),
    z.object({ kind: z.literal('manual'), description: z.string().trim().min(2).max(200), amountCents: zMoneyCents('Amount', { sign: 'positive' }) }),
    // Stock left over at the end (owner, 2026-12-11): its value comes OFF the event's cost — it is still ours to use.
    z.object({ kind: z.literal('leftover'), description: z.string().trim().min(2).max(200), amountCents: zMoneyCents('Value', { sign: 'positive' }) }),
  ])

  fastify.post<{ Params: { id: string } }>('/:id/costs', auth, async (req, reply) => {
    const b = costBody.parse(req.body ?? {})
    const ev = await eventOf(req, req.params.id, 'write')
    if (ev.status !== 'open') throw new AppError('EVENT_NOT_OPEN', 'Reopen the event to change its costs', 409)
    let data: Prisma.BusinessEventCostUncheckedCreateInput
    if (b.kind === 'manual' || b.kind === 'leftover') {
      data = { tenantId: ev.tenantId, eventId: ev.id, kind: b.kind, description: b.description, amountCents: b.amountCents, addedById: req.staffUser!.id }
    } else {
      if (b.kind === 'purchase_order') {
        const po = await prisma.purchaseOrder.findFirst({ where: { id: b.refId, supplier: { tenantId: ev.tenantId } }, select: { id: true } })
        if (!po) throw new NotFoundError('PurchaseOrder', b.refId)
      } else {
        const v = await prisma.cashVoucher.findFirst({ where: { id: b.refId, tenantId: ev.tenantId }, select: { purchaseOrderId: true, reimbursesBillId: true, voidedBillId: true } })
        if (!v) throw new NotFoundError('CashVoucher', b.refId)
        if (v.purchaseOrderId || v.reimbursesBillId || v.voidedBillId) throw new AppError('VOUCHER_BELONGS_TO_PO', 'This voucher is the cash of a purchase order — add the purchase order instead, so the money is counted once', 422)
      }
      const dup = await prisma.businessEventCost.findFirst({ where: { kind: b.kind, refId: b.refId }, select: { eventId: true } })
      if (dup) throw new AppError('ALREADY_ON_EVENT', dup.eventId === ev.id ? 'That is already on this event' : 'That is already on another event', 409)
      data = { tenantId: ev.tenantId, eventId: ev.id, kind: b.kind, refId: b.refId, addedById: req.staffUser!.id }
    }
    let row
    try { row = await prisma.businessEventCost.create({ data }) } catch (e) {
      if ((e as { code?: string }).code === 'P2002') throw new AppError('ALREADY_ON_EVENT', 'That is already on an event', 409)
      throw e
    }
    await audit({ category: 'accounting', action: 'event.cost_add', entity: 'BusinessEvent', entityId: ev.id, tenantId: ev.tenantId, ...who(req), after: { kind: b.kind, ...(b.kind === 'manual' || b.kind === 'leftover' ? { description: b.description, amountCents: b.amountCents } : { refId: b.refId }) } })
    return reply.status(201).send({ id: row.id })
  })

  fastify.delete<{ Params: { id: string; costId: string } }>('/:id/costs/:costId', auth, async (req, reply) => {
    const ev = await eventOf(req, req.params.id, 'write')
    if (ev.status !== 'open') throw new AppError('EVENT_NOT_OPEN', 'Reopen the event to change its costs', 409)
    const row = await prisma.businessEventCost.findFirst({ where: { id: req.params.costId, eventId: ev.id, tenantId: ev.tenantId } })
    if (!row) throw new NotFoundError('EventCost', req.params.costId)
    await prisma.businessEventCost.delete({ where: { id: row.id } })
    await audit({ category: 'accounting', action: 'event.cost_remove', entity: 'BusinessEvent', entityId: ev.id, tenantId: ev.tenantId, ...who(req), before: { kind: row.kind, refId: row.refId, description: row.description, amountCents: toCents(row.amountCents) } })
    return reply.status(204).send()
  })

  fastify.post<{ Params: { id: string } }>('/:id/close', auth, async (req) => {
    const b = z.object({ salesCents: zMoneyCents('Sales', { sign: 'nonnegative' }).default(0), salesNote: z.string().trim().max(500).nullish() }).parse(req.body ?? {})
    const ev = await eventOf(req, req.params.id, 'write')
    if (ev.status === 'cancelled') throw new AppError('EVENT_CANCELLED', 'This event is cancelled', 409)
    const updated = await prisma.businessEvent.update({ where: { id: ev.id }, data: { status: 'closed', salesCents: b.salesCents, salesNote: b.salesNote || null, closedAt: new Date(), closedById: req.staffUser!.id } })
    await audit({ category: 'accounting', action: 'event.close', entity: 'BusinessEvent', entityId: ev.id, tenantId: ev.tenantId, ...who(req), before: { status: ev.status, salesCents: toCents(ev.salesCents) }, after: { status: 'closed', salesCents: b.salesCents } })
    return shape(updated)
  })

  const reason = z.object({ reason: z.string().trim().min(10, 'Give a reason (at least 10 characters)').max(500) })
  for (const [path, to] of [['reopen', 'open'], ['cancel', 'cancelled']] as const) {
    fastify.post<{ Params: { id: string } }>(`/:id/${path}`, auth, async (req) => {
      const b = reason.parse(req.body ?? {})
      const ev = await eventOf(req, req.params.id, 'write')
      if (ev.status === to) throw new AppError('NOTHING_TO_CHANGE', `This event is already ${to}`, 409)
      const updated = await prisma.businessEvent.update({ where: { id: ev.id }, data: { status: to } })
      await audit({ category: 'accounting', action: `event.${path}`, entity: 'BusinessEvent', entityId: ev.id, tenantId: ev.tenantId, ...who(req), before: { status: ev.status }, after: { status: to }, metadata: { reason: b.reason } })
      return shape(updated)
    })
  }
}
