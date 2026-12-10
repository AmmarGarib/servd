// Withholding tax typed by hand on a supplier bill — new and already booked (owner, 2026-12-10). Two companies.
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import Fastify, { type FastifyInstance } from 'fastify'
import { ZodError } from 'zod'
import bcrypt from 'bcryptjs'
import { serviceClient as prisma } from '../src/lib/prisma.js'
import { issueStaffSession } from '../src/modules/auth/service.js'
import { AppError } from '../src/lib/errors.js'
import { ensureChartOfAccounts } from '../src/lib/chartOfAccounts.js'
import { invalidateSetupCache } from '../src/lib/setup-config.js'
import { procurementRoutes } from '../src/modules/procurement/routes.js'
import { fmtPktDate } from '../src/modules/accounting/dates.js'

const RUN = Math.random().toString(36).slice(2, 8)
let A: string
let B: string
let supA: string
let brandB: string
let app: FastifyInstance
const users: Record<string, { id: string; token: string }> = {}

async function mkUser(key: string, role: string, primary: string) {
  const u = await prisma.user.create({
    data: { name: key, email: `${key}.${RUN}@billwht.test`, password: await bcrypt.hash('x-Password-1', 4), role: role as never, isActive: true, accountStatus: 'active', tenantId: primary },
  })
  await prisma.tenantMember.create({ data: { tenantId: primary, userId: u.id } as never }).catch(() => {})
  users[key] = { id: u.id, token: (issueStaffSession(u) as { accessToken: string }).accessToken }
}
const call = (who: string, method: 'GET' | 'POST' | 'PUT', url: string, payload?: unknown) =>
  app.inject({ method, url, headers: { authorization: `Bearer ${users[who]!.token}` }, ...(payload !== undefined ? { payload: payload as object } : {}) })

async function balance(tenantId: string, code: string): Promise<number> {
  const lines = await prisma.journalLine.findMany({ where: { account: { tenantId, code }, journalEntry: { tenantId } }, select: { type: true, amountCents: true } })
  return lines.reduce((s, l) => s + (l.type === 'debit' ? Number(l.amountCents) : -Number(l.amountCents)), 0)
}
async function mkBill(number: string, cents: number): Promise<string> {
  const r = await call('finA', 'POST', '/api/v1/procurement/bills', {
    supplierId: supA, billNumber: number, billDate: fmtPktDate(new Date()),
    lines: [{ description: 'Cleaning supplies', quantity: 1, unitCostCents: cents, expenseAccountCode: '6040' }],
  })
  expect(r.statusCode, r.body).toBe(201)
  return (r.json() as { id: string }).id
}

beforeAll(async () => {
  invalidateSetupCache()
  A = (await prisma.tenant.create({ data: { name: `BW A ${RUN}`, slug: `bw-a-${RUN}` } })).id
  B = (await prisma.tenant.create({ data: { name: `BW B ${RUN}`, slug: `bw-b-${RUN}` } })).id
  await ensureChartOfAccounts(A)
  await ensureChartOfAccounts(B)
  supA = (await prisma.supplier.create({ data: { name: `Mill ${RUN}`, tenantId: A, paymentTermsDays: 10, filerStatus: 'filer' } })).id
  brandB = (await prisma.concept.create({ data: { name: `BW Brand B ${RUN}`, slug: `bw-b-brand-${RUN}`, type: 'restaurant', tenantId: B, taxRateCash: 15, taxRateCard: 8 } })).id
  await mkUser('ceo', 'admin', A)
  await mkUser('finA', 'finance', A)
  await mkUser('finB', 'finance', B)
  await mkUser('mgr', 'fnb_manager', A)
  app = Fastify()
  app.setErrorHandler((err, _req, reply) => {
    if (err instanceof AppError) return reply.status(err.statusCode).send({ error: { code: err.code, message: err.message } })
    if (err instanceof ZodError) return reply.status(400).send({ error: { code: 'VALIDATION_ERROR', issues: err.issues } })
    return reply.status(500).send({ error: { code: 'INTERNAL', message: (err as Error).message } })
  })
  await app.register(procurementRoutes, { prefix: '/api/v1/procurement' })
  await app.ready()
})
afterAll(async () => { invalidateSetupCache(); await app.close() })

const code = (r: { json: () => unknown }) => (r.json() as { error?: { code?: string } }).error?.code
const put = (who: string, id: string, payload: unknown) => call(who, 'PUT', `/api/v1/procurement/bills/${id}/withholding`, payload)

describe('withholding tax typed by hand on a supplier bill', () => {
  it('a new bill carries the typed amount, whatever the company switch says', async () => {
    const before = { ap: await balance(A, '2010'), wht: await balance(A, '2040') }
    const r = await call('finA', 'POST', '/api/v1/procurement/bills', {
      supplierId: supA, billNumber: `BW-NEW-${RUN}`, billDate: fmtPktDate(new Date()), whtSection: '153_1_b', whtCents: 2_000,
      lines: [{ description: 'Design work', quantity: 1, unitCostCents: 40_000, expenseAccountCode: '6040' }],
    })
    expect(r.statusCode, r.body).toBe(201)
    const bill = await prisma.supplierBill.findUniqueOrThrow({ where: { id: r.json().id } })
    expect(Number(bill.whtCents)).toBe(2_000)
    expect(bill.whtRateBps).toBeNull()
    expect(await balance(A, '2040')).toBe(before.wht - 2_000)
    expect(await balance(A, '2010')).toBe(before.ap - 38_000)
    // More than the bill, or tax with no section, is refused.
    const bad = { supplierId: supA, billDate: fmtPktDate(new Date()), lines: [{ description: 'x', quantity: 1, unitCostCents: 1_000, expenseAccountCode: '6040' }] }
    expect(code(await call('finA', 'POST', '/api/v1/procurement/bills', { ...bad, billNumber: `BW-BAD1-${RUN}`, whtCents: 1_001 }))).toBe('WHT_OVER_BILL')
    expect(code(await call('finA', 'POST', '/api/v1/procurement/bills', { ...bad, billNumber: `BW-BAD2-${RUN}`, whtSection: 'none', whtCents: 10 }))).toBe('WHT_SECTION_REQUIRED')
  })

  it('an old bill: one correcting entry for the difference, up and down; a void takes it off; other company 404', async () => {
    const id = await mkBill(`BW-OLD-${RUN}`, 40_000)
    const before = { ap: await balance(A, '2010'), wht: await balance(A, '2040') }
    const reason = 'Tax deducted at source on this bill'
    expect((await put('finB', id, { whtCents: 1_500, reason })).statusCode).toBe(404)
    expect((await put('mgr', id, { whtCents: 1_500, reason })).statusCode).toBe(403)
    expect((await put('finA', id, { whtCents: 1_500, reason: 'short' })).statusCode).toBe(400)
    expect(code(await put('finA', id, { whtCents: 40_001, reason }))).toBe('WHT_OVER_BILL')
    const up = await put('finA', id, { whtCents: 1_500, whtSection: '153_1_a', reason })
    expect(up.statusCode, up.body).toBe(200)
    expect(up.json()).toMatchObject({ fromCents: 0, whtCents: 1_500, dueCents: 38_500, status: 'open' })
    expect(await balance(A, '2040')).toBe(before.wht - 1_500)
    expect(await balance(A, '2010')).toBe(before.ap + 1_500)
    expect(code(await put('finA', id, { whtCents: 1_500, whtSection: '153_1_a', reason }))).toBe('NOTHING_TO_CHANGE')
    const down = await put('ceo', id, { whtCents: 500, reason })
    expect(down.statusCode, down.body).toBe(200)
    expect(await balance(A, '2040')).toBe(before.wht - 500)
    expect(await balance(A, '2010')).toBe(before.ap + 500)
    expect(Number((await prisma.supplierBill.findUniqueOrThrow({ where: { id } })).whtCents)).toBe(500)
    expect(await prisma.auditLog.count({ where: { action: 'supplier.bill.withholding_set', entityId: id, tenantId: A } })).toBe(2)
    // Void: the bill's own entry and the withholding changes all come off.
    const v = await call('finA', 'POST', `/api/v1/procurement/bills/${id}/void`, { reason: 'Entered against the wrong supplier' })
    expect(v.statusCode, v.body).toBe(200)
    expect(await balance(A, '2040')).toBe(before.wht)
    expect(await balance(A, '2010')).toBe(before.ap + 40_000)
    expect(code(await put('finA', id, { whtCents: 100, reason }))).toBe('BILL_NOT_OPEN')
  })

  it('never more than the supplier is still owed; setting it on a part-paid bill can finish it', async () => {
    const id = await mkBill(`BW-PAID-${RUN}`, 10_000)
    await prisma.supplierBill.update({ where: { id }, data: { paidCents: 9_000, status: 'partially_paid' } })
    expect(code(await put('finA', id, { whtCents: 1_001, reason: 'Tax deducted at source on this bill' }))).toBe('WHT_OVER_DUE')
    const ok = await put('finA', id, { whtCents: 1_000, reason: 'Tax deducted at source on this bill' })
    expect(ok.statusCode, ok.body).toBe(200)
    expect(ok.json()).toMatchObject({ dueCents: 0, status: 'paid' })
  })
})
