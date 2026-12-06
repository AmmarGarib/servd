// GET /approvals/sent — "sent by you, still waiting" (owner, 2026-12-06).
//   - what the caller raised or passed on (finance's approval) that still waits on the next person;
//   - never an item somebody else sent, a decided item, or anything of a company the caller is not in (two companies).
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import Fastify, { type FastifyInstance } from 'fastify'
import { prisma, mkCompany, mkUser, type Company, type Who } from './connectorsFixtures.js'
import { sentRoutes } from '../src/modules/approvals/sent.js'

let app: FastifyInstance
let A: Company, B: Company, finA: Who, finB: Who, cook: Who
const stamp = Date.now()
const get = (who: Who) => app.inject({ method: 'GET', url: '/approvals/sent', headers: { authorization: `Bearer ${who.token}` } })
let seq = 0
const voucher = (tenantId: string, data: Record<string, unknown>) => prisma.cashVoucher.create({
  data: { tenantId, seq: ++seq, number: `CV-${String(seq).padStart(5, '0')}-${stamp}`, voucherDate: new Date(), payeeName: 'Payee', purpose: 'Fuel for the van', amountCents: 250_000, preparedById: cook.id, ...data } as never,
})

beforeAll(async () => {
  A = await mkCompany(`sent-a-${stamp}`); B = await mkCompany(`sent-b-${stamp}`)
  finA = await mkUser('sent-fin-a', 'finance', A.tenantId); finB = await mkUser('sent-fin-b', 'finance', B.tenantId)
  cook = await mkUser('sent-cook-a', 'cashier', A.tenantId)
  // A: finance approved the cook's request → waits on the CEO, finance "passed it on"; the cook "raised" it.
  await voucher(A.tenantId, { status: 'finance_approved', financeApprovedById: finA.id, financeApprovedAt: new Date() })
  // A: finance raised one itself, still waiting on the CEO.
  await voucher(A.tenantId, { status: 'finance_approved', preparedById: finA.id, financeApprovedById: finA.id, purpose: 'Printer ink' })
  // A: already approved by the CEO → not waiting any more.
  await voucher(A.tenantId, { status: 'approved', preparedById: finA.id, financeApprovedById: finA.id, purpose: 'Decided already' })
  // A: the cook's request still with finance — not finance's "sent".
  await voucher(A.tenantId, { status: 'submitted', purpose: 'Still with finance' })
  // B: B's finance sent one up.
  await voucher(B.tenantId, { status: 'finance_approved', preparedById: finB.id, financeApprovedById: finB.id, purpose: 'Company B secret' })
  // A row in B that (wrongly) carries A's finance id must never reach A's finance: not a member of B.
  await voucher(B.tenantId, { status: 'finance_approved', preparedById: finB.id, financeApprovedById: finA.id, purpose: 'Foreign row' })
  await prisma.periodReopenRequest.create({ data: { tenantId: A.tenantId, reason: 'Need to book a late bill', status: 'pending', requestedById: finA.id, lockedThrough: new Date() } as never })
  app = Fastify()
  await app.register(sentRoutes, { prefix: '/approvals' })
  await app.ready()
}, 60_000)
afterAll(async () => { await app?.close() })

describe('GET /approvals/sent', () => {
  it('lists what finance raised or passed on that still waits on the CEO', async () => {
    const rows = (await get(finA)).json() as Array<Record<string, unknown>>
    const vouchers = rows.filter((r) => r.type === 'cash_voucher')
    expect(vouchers).toHaveLength(2)
    expect(vouchers.every((r) => r.waitingOn === 'ceo' && r.tenantId === A.tenantId && r.company)).toBe(true)
    expect(vouchers.map((r) => r.yourPart).sort()).toEqual(['passed_on', 'raised'])
    expect(vouchers[0]).toMatchObject({ amountCents: 250_000, link: '/finance/cash-vouchers' })
    expect(rows.find((r) => r.type === 'period_reopen')).toMatchObject({ waitingOn: 'ceo', yourPart: 'raised' })
    const text = JSON.stringify(rows)
    expect(text).not.toContain('Decided already')
    expect(text).not.toContain('Still with finance')
  })
  it("shows the raiser their own request and who it waits on", async () => {
    const rows = (await get(cook)).json() as Array<Record<string, unknown>>
    expect(rows.map((r) => [r.yourPart, r.waitingOn]).sort()).toEqual([['raised', 'ceo'], ['raised', 'finance']])
  })
  it("never another company's items", async () => {
    const a = JSON.stringify((await get(finA)).json())
    expect(a).not.toContain('Company B secret')
    expect(a).not.toContain('Foreign row')
    const b = (await get(finB)).json() as Array<Record<string, unknown>>
    expect(b).toHaveLength(2)
    expect(b.every((r) => r.tenantId === B.tenantId)).toBe(true)
    expect(JSON.stringify(b)).not.toContain('Printer ink')
  })
  it('needs a staff session', async () => {
    expect((await app.inject({ method: 'GET', url: '/approvals/sent' })).statusCode).toBe(401)
  })
})
