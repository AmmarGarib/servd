// Events (owner, 2026-12-10): POs / cash vouchers / typed costs tagged to an event, sales logged at the end, profit shown.
// Two companies: B never sees or touches A's event, and never links A's documents.
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import Fastify, { type FastifyInstance } from 'fastify'
import { ZodError } from 'zod'
import { serviceClient as prisma } from '../src/lib/prisma.js'
import { AppError } from '../src/lib/errors.js'
import { eventRoutes, eventsOfPos } from '../src/modules/events/routes.js'
import { posRoutes } from '../src/modules/pos/routes.js'
import { procurementRoutes } from '../src/modules/procurement/routes.js'
import { mkCompany, mkUser, type Company, type Who } from './connectorsFixtures.js'

let app: FastifyInstance
let A: Company
let B: Company
let ceoA: Who
let finA: Who
let cashierA: Who
let ceoB: Who
let poA = ''
let poA2 = ''
let poB = ''
let cvA = ''
let cvPo = ''

const call = (w: Who, method: 'GET' | 'POST' | 'PATCH' | 'DELETE', url: string, payload?: unknown) =>
  app.inject({ method, url: `/business-events${url}`, payload: payload as never, headers: { authorization: `Bearer ${w.token}` } })
const code = (r: { json: () => { error?: { code?: string } } }) => r.json().error?.code

const mkPo = async (tenantId: string, name: string, totalCents: number) => {
  const s = await prisma.supplier.create({ data: { name, tenantId } })
  return (await prisma.purchaseOrder.create({ data: { supplierId: s.id, status: 'approved', reference: `PO-${name}`, totalCents } })).id
}
const mkCv = async (tenantId: string, seq: number, amountCents: number, who: string, extra: Record<string, unknown> = {}) =>
  (await prisma.cashVoucher.create({ data: { tenantId, seq, number: `CV-EV${seq}`, voucherDate: new Date(), payeeName: 'Event crew', purpose: 'Stall rent', amountCents, preparedById: who, status: 'approved', ...extra } as never })).id

beforeAll(async () => {
  A = await mkCompany('evt-a'); B = await mkCompany('evt-b')
  ceoA = await mkUser('evtCeoA', 'admin', A.tenantId); finA = await mkUser('evtFinA', 'finance', A.tenantId)
  cashierA = await mkUser('evtCashA', 'cashier', A.tenantId); ceoB = await mkUser('evtCeoB', 'admin', B.tenantId)
  poA = await mkPo(A.tenantId, 'EVT-A1', 500_000); poA2 = await mkPo(A.tenantId, 'EVT-A2', 100_000); poB = await mkPo(B.tenantId, 'EVT-B1', 70_000)
  cvA = await mkCv(A.tenantId, 9001, 200_000, ceoA.id)
  cvPo = await mkCv(A.tenantId, 9002, 100_000, ceoA.id, { purchaseOrderId: poA2 })
  app = Fastify()
  app.setErrorHandler((err, _req, reply) => {
    if (err instanceof AppError) return reply.status(err.statusCode).send({ error: { code: err.code, message: err.message } })
    if (err instanceof ZodError) return reply.status(400).send({ error: { code: 'VALIDATION_ERROR', issues: err.issues } })
    return reply.status((err as { statusCode?: number }).statusCode ?? 500).send({ error: { code: 'ERR', message: (err as Error).message } })
  })
  await app.register(eventRoutes, { prefix: '/business-events' })
  await app.register(posRoutes, { prefix: '/pos' })
  await app.register(procurementRoutes, { prefix: '/procurement' })
  await app.ready()
}, 60_000)
afterAll(async () => { await app?.close() })

describe('events: costs tagged, sales logged, profit shown', () => {
  let ev = ''
  it('creates in the active company; finance may, a cashier may not', async () => {
    expect((await call(cashierA, 'POST', '', { name: 'Food festival', startDate: '2026-12-12' })).statusCode).toBe(403)
    expect(code(await call(finA, 'POST', '', { name: 'Food festival', startDate: '2026-12-12', endDate: '2026-12-10' }))).toBe('END_BEFORE_START')
    const r = await call(finA, 'POST', '', { name: 'Food festival', startDate: '2026-12-12', endDate: '2026-12-13', venue: 'Beach View Park' })
    expect(r.statusCode, r.body).toBe(201)
    ev = r.json().id
    expect((await prisma.businessEvent.findUniqueOrThrow({ where: { id: ev } })).tenantId).toBe(A.tenantId)
  })

  it('company B gets 404 on A\'s event and cannot link A\'s or its own documents to it', async () => {
    expect((await call(ceoB, 'GET', `/${ev}`)).statusCode).toBe(404)
    expect((await call(ceoB, 'POST', `/${ev}/costs`, { kind: 'purchase_order', refId: poB })).statusCode).toBe(404)
    expect((await call(ceoB, 'POST', `/${ev}/close`, { salesCents: 1 })).statusCode).toBe(404)
    expect((await call(ceoB, 'GET', '')).json()).toHaveLength(0)
    // A cannot pull B's PO onto its event either.
    expect((await call(ceoA, 'POST', `/${ev}/costs`, { kind: 'purchase_order', refId: poB })).statusCode).toBe(404)
  })

  it('links a PO, a voucher and a typed cost; a PO\'s own voucher is refused; nothing links twice', async () => {
    const cands = (await call(finA, 'GET', `/${ev}/candidates?kind=purchase_order`)).json() as Array<{ id: string }>
    expect(cands.map((c) => c.id)).toEqual(expect.arrayContaining([poA, poA2]))
    expect(cands.map((c) => c.id)).not.toContain(poB)
    expect((await call(finA, 'POST', `/${ev}/costs`, { kind: 'purchase_order', refId: poA })).statusCode).toBe(201)
    expect(code(await call(finA, 'POST', `/${ev}/costs`, { kind: 'purchase_order', refId: poA }))).toBe('ALREADY_ON_EVENT')
    expect((await call(finA, 'POST', `/${ev}/costs`, { kind: 'cash_voucher', refId: cvA })).statusCode).toBe(201)
    expect(code(await call(finA, 'POST', `/${ev}/costs`, { kind: 'cash_voucher', refId: cvPo }))).toBe('VOUCHER_BELONGS_TO_PO')
    const vc = (await call(finA, 'GET', `/${ev}/candidates?kind=cash_voucher`)).json() as Array<{ id: string }>
    expect(vc.map((c) => c.id)).not.toContain(cvA)
    expect(vc.map((c) => c.id)).not.toContain(cvPo)
    expect((await call(finA, 'POST', `/${ev}/costs`, { kind: 'manual', description: 'Generator fuel', amountCents: 30_000 })).statusCode).toBe(201)
    // A second event cannot take the same PO.
    const other = (await call(ceoA, 'POST', '', { name: 'Second event', startDate: '2026-12-20' })).json().id as string
    expect(code(await call(ceoA, 'POST', `/${other}/costs`, { kind: 'purchase_order', refId: poA }))).toBe('ALREADY_ON_EVENT')
    const d = (await call(finA, 'GET', `/${ev}`)).json()
    expect(d.lines).toHaveLength(3)
    expect(d.costCents).toBe(730_000)
    expect(d.profitCents).toBeNull()
  })

  it('follows the document: a cancelled PO counts 0; closing logs sales and shows the profit; posts nothing', async () => {
    const entries = await prisma.journalEntry.count({ where: { tenantId: A.tenantId } })
    const r = await call(finA, 'POST', `/${ev}/close`, { salesCents: 1_000_000, salesNote: 'Two days, cash and card' })
    expect(r.statusCode, r.body).toBe(200)
    let d = (await call(finA, 'GET', `/${ev}`)).json()
    expect(d).toMatchObject({ status: 'closed', salesCents: 1_000_000, costCents: 730_000, profitCents: 270_000, marginPct: 27 })
    expect(code(await call(finA, 'POST', `/${ev}/costs`, { kind: 'manual', description: 'Late cost', amountCents: 100 }))).toBe('EVENT_NOT_OPEN')
    await prisma.purchaseOrder.update({ where: { id: poA }, data: { status: 'cancelled' } })
    d = (await call(finA, 'GET', `/${ev}`)).json()
    expect(d.costCents).toBe(230_000)
    expect(d.profitCents).toBe(770_000)
    expect(await prisma.journalEntry.count({ where: { tenantId: A.tenantId } })).toBe(entries)
    const list = (await call(ceoA, 'GET', '?status=closed')).json() as Array<{ id: string; profitCents: number }>
    expect(list.find((x) => x.id === ev)?.profitCents).toBe(770_000)
  })

  it('reopen needs a reason; a line comes off; the document itself is untouched', async () => {
    expect((await call(finA, 'POST', `/${ev}/reopen`, { reason: 'short' })).statusCode).toBe(400)
    expect((await call(finA, 'POST', `/${ev}/reopen`, { reason: 'A late invoice came in for the stall' })).statusCode).toBe(200)
    const d = (await call(finA, 'GET', `/${ev}`)).json() as { lines: Array<{ id: string; kind: string }> }
    const cv = d.lines.find((l) => l.kind === 'cash_voucher')!
    expect((await call(ceoB, 'DELETE', `/${ev}/costs/${cv.id}`)).statusCode).toBe(404)
    expect((await call(finA, 'DELETE', `/${ev}/costs/${cv.id}`)).statusCode).toBe(204)
    expect((await prisma.cashVoucher.findUniqueOrThrow({ where: { id: cvA } })).status).toBe('approved')
    expect((await call(finA, 'GET', `/${ev}/candidates?kind=cash_voucher`)).json().map((c: { id: string }) => c.id)).toContain(cvA)
  })
})

describe('event shifts on the till and "what is this PO for" (owner, 2026-12-11)', () => {
  const raw = (w: Who, method: 'GET' | 'POST', url: string, payload?: unknown) =>
    app.inject({ method, url, payload: payload as never, headers: { authorization: `Bearer ${w.token}` } })
  let ev = ''
  let evB = ''
  it('a drawer opens as an event shift; its completed bills are the event\'s till sales, before tax and tips', async () => {
    ev = (await call(finA, 'POST', '', { name: 'Winter bazaar', startDate: '2026-12-20' })).json().id
    evB = (await call(ceoB, 'POST', '', { name: 'B fair', startDate: '2026-12-20' })).json().id
    // The cashier sees only its own company's open events, and cannot open a drawer for another company's.
    const open = (await raw(cashierA, 'GET', '/pos/events/open')).json().events as Array<{ id: string }>
    expect(open.map((e) => e.id)).toContain(ev)
    expect(open.map((e) => e.id)).not.toContain(evB)
    expect((await raw(cashierA, 'POST', '/pos/shifts/open', { openingFloatCents: 0, businessEventId: evB })).statusCode).toBe(404)
    const sh = await raw(cashierA, 'POST', '/pos/shifts/open', { openingFloatCents: 0, businessEventId: ev })
    expect(sh.statusCode, sh.body).toBe(201)
    const cur = (await raw(cashierA, 'GET', '/pos/shifts/current')).json().shift
    expect(cur.businessEvent).toMatchObject({ id: ev, name: 'Winter bazaar' })
    // Nothing rung yet: sales are 0 from the till, not "unknown".
    expect((await call(finA, 'GET', `/${ev}`)).json()).toMatchObject({ tillSalesCents: 0, eventShifts: 1, salesCents: 0 })
    const mk = (status: 'completed' | 'cancelled', total: number, tax: number, tip: number) => prisma.order.create({ data: {
      conceptId: A.conceptId, source: 'pos', externalId: `evt-${status}-${total}-${Date.now()}`, status, placedAt: new Date(),
      totalCents: total, taxCents: tax, tipCents: tip, shiftId: sh.json().id,
    } })
    await mk('completed', 115_000, 15_000, 0); await mk('completed', 60_000, 5_000, 5_000); await mk('cancelled', 99_000, 9_000, 0)
    const d = (await call(finA, 'GET', `/${ev}`)).json()
    expect(d).toMatchObject({ tillSalesCents: 150_000, tillBills: 2, salesCents: 150_000 })
    // Sales NOT rung on the till are typed at the close and added; B never sees any of it.
    await call(finA, 'POST', `/${ev}/close`, { salesCents: 20_000, salesNote: 'Pre-sold vouchers' })
    expect((await call(finA, 'GET', `/${ev}`)).json()).toMatchObject({ tillSalesCents: 150_000, otherSalesCents: 20_000, salesCents: 170_000 })
    expect((await call(ceoB, 'GET', `/${ev}`)).statusCode).toBe(404)
    // A closed event takes no new drawer.
    await prisma.shift.updateMany({ where: { id: sh.json().id }, data: { status: 'closed', closedAt: new Date() } })
    expect(code(await raw(cashierA, 'POST', '/pos/shifts/open', { openingFloatCents: 0, businessEventId: ev }))).toBe('EVENT_NOT_OPEN')
    await call(finA, 'POST', `/${ev}/reopen`, { reason: 'More purchases to add' })
  })

  it('a new PO says what it is for and the date; an event PO lands on the event, operations takes it off', async () => {
    const sup = await prisma.supplier.create({ data: { name: 'EVT purpose supplier', tenantId: A.tenantId } })
    const item = await prisma.inventoryItem.create({ data: { tenantId: A.tenantId, name: 'EVT flour', unit: 'kg', category: 'food', unitCostCents: 50000 } as never })
    const line = { inventoryItemId: item.id, quantityOrdered: 2, unitCostCents: 50_000 }
    const body = { supplierId: sup.id, lines: [line] }
    expect(code(await raw(ceoA, 'POST', '/procurement/purchase-orders', { ...body, purpose: 'operations' }))).toBe('FOR_DATE_REQUIRED')
    expect(code(await raw(ceoA, 'POST', '/procurement/purchase-orders', { ...body, purpose: 'event', forDate: '2026-12-20' }))).toBe('EVENT_REQUIRED')
    // Another company's event is not found.
    expect((await raw(ceoA, 'POST', '/procurement/purchase-orders', { ...body, purpose: 'event', forDate: '2026-12-20', eventId: evB })).statusCode).toBe(404)
    const r = await raw(ceoA, 'POST', '/procurement/purchase-orders', { ...body, purpose: 'event', forDate: '2026-12-20', eventId: ev })
    expect(r.statusCode, r.body).toBe(201)
    const poId = r.json().id as string
    expect((await eventsOfPos([poId])).get(poId)).toMatchObject({ id: ev })
    expect((await prisma.purchaseOrder.findUniqueOrThrow({ where: { id: poId } })).forDate?.toISOString().slice(0, 10)).toBe('2026-12-20')
    const d = (await raw(ceoA, 'GET', `/procurement/purchase-orders/${poId}`)).json()
    expect(d.event).toMatchObject({ id: ev, name: 'Winter bazaar' })
    expect((await call(finA, 'GET', `/${ev}`)).json().costCents).toBe(100_000)
    // Edited to regular operations: off the event, the date kept.
    const e = await app.inject({ method: 'PATCH', url: `/procurement/purchase-orders/${poId}`, payload: { ...body, purpose: 'operations', forDate: '2026-12-21' }, headers: { authorization: `Bearer ${ceoA.token}` } })
    expect(e.statusCode, e.body).toBe(200)
    expect((await eventsOfPos([poId])).has(poId)).toBe(false)
    expect((await call(finA, 'GET', `/${ev}`)).json().costCents).toBe(0)
    // Leftover stock at the end comes OFF the cost; the PO's lines are listed to value it.
    await raw(ceoA, 'POST', '/procurement/purchase-orders', { ...body, purpose: 'event', forDate: '2026-12-20', eventId: ev })
    const items = (await call(finA, 'GET', `/${ev}/po-items`)).json() as Array<{ name: string; rateCents: number; quantity: number }>
    expect(items[0]).toMatchObject({ name: 'EVT flour', rateCents: 50_000, quantity: 2 })
    expect((await call(ceoB, 'GET', `/${ev}/po-items`)).statusCode).toBe(404)
    expect((await call(finA, 'POST', `/${ev}/costs`, { kind: 'leftover', description: 'EVT flour — 1 kg left', amountCents: 50_000 })).statusCode).toBe(201)
    const withLeft = (await call(finA, 'GET', `/${ev}`)).json()
    expect(withLeft).toMatchObject({ spentCents: 100_000, leftoverCents: 50_000, costCents: 50_000 })
    // Day by day, for a multi-day event: both test bills were rung today.
    expect(withLeft.days).toHaveLength(1)
    expect(withLeft.days[0]).toMatchObject({ cents: 150_000, bills: 2 })
    // A PO with no purpose sent (older callers) is saved as before.
    expect((await raw(ceoA, 'POST', '/procurement/purchase-orders', body)).statusCode).toBe(201)
  })
})
