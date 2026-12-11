// Accounting → Inter-company (H30). index.ts registers this plugin at
// /accounting/intercompany — under the existing '/accounting' module gate
// (module 'accounting'; no widening: the CEO holds every module and the
// approvals inbox reads the transfers list as the CEO).
//
//   GET  /companies                       the caller's companies + what they may do here
//   GET  /balances?asOf=YYYY-MM-DD        pair balances (both sides only for a member of both)
//   GET  /transfers?status=&limit=        transfers touching the read scope
//   GET  /transfers/:id
//   POST /transfers                       finance / CEO prepare (CEO: postNow). A
//                                         settlement: method bank_transfer | bank_deposit |
//                                         cheque | cash (old 'bank' = bank_transfer) and
//                                         bankReference — the payment reference #,
//                                         required for every method (422
//                                         PAYMENT_REFERENCE_REQUIRED). 201 → the transfer
//                                         + referenceUsedBefore (a warning only).
//   POST /transfers/:id/approve|reject    lib/approvalRights.ts assertCanApprove:
//                                         the CEO of both companies; on a head-office
//                                         pair also a Finance delegate covering the
//                                         company (never the preparer)
//   POST /transfers/:id/reverse           CEO, member of both companies
//   GET  /fleet?from=YYYY-MM&to=YYYY-MM   shared-fleet agreements, rates, trips, charges
//   PUT  /fleet/:agreementId/rate         CEO, member of both (new history row)
//   POST /fleet/charge {month?, agreementId?}    CEO "Charge now" (also the close checklist's fix)
//   GET  /tie-out?asOf=YYYY-MM-DD         2050 / 2060 / 2080 vs subledgers + pre-split residue
//   POST /legacy-writeoff                 CEO, once per company and code (dry run first)
//   Cost splits (owner, 2026-11-07; costSplit.ts header is the contract):
//   GET  /splits?sourceEntryId=&payrollRunId=&status=&limit=   splits touching the read scope
//   GET  /splits/preview?sourceEntryId=|payrollRunId=          the split base, the companies, a live split
//   GET  /splits/:id
//   POST /splits                          the CEO / finance (accounting) post at once
//   POST /splits/:id/reverse {reason}     the same people, member of every company
//
// Company separation: lists read through resolveTenantScope (a transfer shows
// to either party's members); an existing row the caller cannot see is 404;
// anything that speaks for both companies needs membership of both
// (lib/companyPairs.ts — 403 NOT_IN_BOTH_COMPANIES), and a NEW transfer or
// rate also needs the active company to be one of the two (422
// ACTIVE_COMPANY_NOT_A_PARTY). Audits are written in BOTH companies.
//
// Head-office pairs (D1; the owner chose to reuse this engine): a member of a
// head office, acting as it, prepares settlements and adjustments with a
// company it serves through a LIVE link (lib/companyPairs.ts
// assertPairPreparer), and sees that pair's transfers and balances — read on
// serviceClient, scoped explicitly to (their head office, the served company);
// through the head-office lens they see NOTHING else of the served company's
// inter-company rows. Approve / reject go through lib/approvalRights.ts
// (approvalSubject → assertCanApprove, ceoOnly unless it is a head-office
// pair). With no head office linked every path is exactly as before.

import { approvalWaiting } from '../approvals/notify.js'
import type { FastifyInstance, FastifyRequest } from 'fastify'
import { z } from 'zod'
import type { Prisma, UserRole } from '@prisma/client'
import { prisma, serviceClient } from '../../lib/prisma.js'
import { requireAuth, FINANCIALS_VIEWERS, ADMIN_ONLY } from '../auth/middleware.js'
import { AppError, ForbiddenError, NotFoundError } from '../../lib/errors.js'
import { resolveTenantScope, activeTenantId } from '../../lib/tenantScope.js'
import { assertBothSidesOwned, assertPairPreparer, isMemberOfBoth } from '../../lib/companyPairs.js'
import { fmtPkrCents, toCents } from '../../lib/money.js'
import { fmtPktDate } from '../accounting/dates.js'
import { ACCOUNT_SETTLEMENT } from './service.js'
import { reachMapOf } from '../../lib/headOffice.js'
import { approvalInputOf, approvalSubject, assertCanApprove, auditApproval, canApprove, type ApprovalGrant } from '../../lib/approvalRights.js'
import { audit } from '../../lib/audit.js'
import { zInt4Cents, zMoneyCents } from '../../lib/money.js'
import { zPaymentRef } from '../../lib/bankAccounts.js'
import { findPaymentReferenceUses, type PaymentRefUse } from '../../lib/paymentRefs.js'
import { parsePktEndOfDay } from '../accounting/dates.js'
import { counterpartiesOf, pairBalances, pairKey, sideBalances } from './accounts.js'
import {
  TRANSFER_KINDS, SETTLEMENT_METHODS, approveTransfer, createTransfer, presentTransfers, rejectTransfer, reverseTransfer,
  type TransferActor, type TransferRow,
} from './service.js'
import {
  addMonths, assertMonth, chargeFleetMonth, fleetMonths, isMonthEnded, monthOf, monthsBetween, ratesOf, setFleetRate,
  type FleetChargeResult,
} from './fleet.js'
import { LEGACY_CODES, controlTieOut, legacyDifference, writeOffLegacy, type LegacyCode } from './legacy.js'
import {
  COST_SPLITTERS, MAX_SHARES, ceoIdsOf, createCostSplit, presentSplits, resolveSource, reverseCostSplit, type SplitRow,
} from './costSplit.js'
import { notifyStaffMany, queueStaffNotify } from '../../lib/staffNotify.js'

/** Who prepares a transfer: finance and the CEO. Only the CEO approves, posts at once, reverses, sets rates. */
export const TRANSFER_PREPARERS = ['admin', 'finance'] as UserRole[]
/** "2025 Stipends Payable" / "2025 — Stipends Payable" → "2025". */
const leadingCode = (v: string): string => (/^[^\s—–]+/.exec(v)?.[0] ?? v).slice(0, 20)

const STATUSES = ['submitted', 'posted', 'rejected', 'reversed'] as const
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/
const ISO_MONTH = /^\d{4}-(0[1-9]|1[0-2])$/
/** How far back "Charge now" without a month looks for uncharged months. */
const CHARGE_NOW_MAX_MONTHS = 24

/** The CEO (ADMIN_ONLY) — approves, posts at once, reverses, sets rates, charges, writes off. */
const isCeo = (role: string) => (ADMIN_ONLY as string[]).includes(role)

function actorOf(req: FastifyRequest): TransferActor {
  const su = req.staffUser!
  return { id: su.id, role: su.role, tenantId: su.tenantId, memberTenantIds: su.memberTenantIds }
}

function asOfParam(v: string | undefined): Date | undefined {
  if (!v) return undefined
  if (!ISO_DATE.test(v)) throw new AppError('INVALID_DATE', 'Give asOf as YYYY-MM-DD', 422)
  return parsePktEndOfDay(v)
}

async function companyNames(ids: string[]): Promise<Map<string, string>> {
  const rows = ids.length ? await serviceClient.tenant.findMany({ where: { id: { in: Array.from(new Set(ids)) } }, select: { id: true, name: true } }) : []
  return new Map(rows.map((t) => [t.id, t.name]))
}

/** One audit row in EACH company of the pair (the document belongs to both). */
async function auditBoth(req: FastifyRequest, tenantIds: string[], action: string, entity: string, entityId: string, after: unknown, metadata?: unknown): Promise<void> {
  const su = req.staffUser!
  for (const tenantId of Array.from(new Set(tenantIds))) {
    await audit({ category: 'accounting', action, entity, entityId, userId: su.id, userEmail: su.email, tenantId, after, ...(metadata !== undefined && { metadata }) })
  }
}

/**
 * Where else a company of the settlement that the caller belongs to already
 * recorded its payment reference # (a member of both sees both; a head-office
 * preparer only their head office's), this transfer left out. A warning only.
 */
async function referenceUsesOfPair(t: TransferRow, memberIds: readonly string[]): Promise<PaymentRefUse[]> {
  if (t.kind !== 'settlement' || !t.bankReference) return []
  const exclude = { kind: 'intercompany_transfer' as const, id: t.id }
  const sides = [t.tenantId, t.counterpartyTenantId].filter((id) => memberIds.includes(id))
  const found = await Promise.all(sides.map((id) => findPaymentReferenceUses(serviceClient, id, t.bankReference!, { exclude })))
  const seen = new Set<string>()
  return found.flat()
    .filter((u) => (seen.has(`${u.kind}:${u.id}`) ? false : (seen.add(`${u.kind}:${u.id}`), true)))
    .sort((x, y) => y.at.localeCompare(x.at))
    .slice(0, 5)
}

/** A transfer the caller's companies are a party to (write scope), else 404. */
async function transferInWriteScope(req: FastifyRequest, id: string): Promise<TransferRow> {
  const members = req.staffUser!.memberTenantIds
  const t = await prisma.intercompanyTransfer.findFirst({
    where: { id, OR: [{ tenantId: { in: members } }, { counterpartyTenantId: { in: members } }] },
  })
  if (!t) throw new NotFoundError('Transfer', id)
  return t
}

// ─── Head-office pairs (D1) ──────────────────────────────────────────────────

/**
 * True when (a, b) is a head-office pair the caller sees through a head office
 * they belong to: one side is such a head office and the other a company it
 * serves through a LIVE link (the auth middleware's reach map — never cached).
 */
function isOwnHeadOfficePair(req: FastifyRequest, a: string, b: string): boolean {
  const reach = reachMapOf(req)
  return !!(reach.get(a)?.includes(b) || reach.get(b)?.includes(a))
}

/**
 * The transfers the caller sees in `scopeIds` (resolveTenantScope), as two
 * explicit filters:
 *   member  either side is an in-scope company the caller belongs to (as
 *           before; read through `prisma`);
 *   ho      for an in-scope company the caller only REACHES (the head-office
 *           lens), just its pairs with the caller's own head offices (read on
 *           serviceClient — nothing else of that company's rows).
 */
function transferFilters(req: FastifyRequest, scopeIds: readonly string[]): { member: Prisma.IntercompanyTransferWhereInput | null; ho: Prisma.IntercompanyTransferWhereInput | null } {
  const members = new Set(req.staffUser!.memberTenantIds)
  const memberScope = scopeIds.filter((t) => members.has(t))
  const reach = reachMapOf(req)
  const hoPairs: Prisma.IntercompanyTransferWhereInput[] = []
  for (const c of scopeIds) {
    if (members.has(c)) continue
    for (const ho of reach.get(c) ?? []) {
      if (!members.has(ho)) continue
      hoPairs.push({ tenantId: ho, counterpartyTenantId: c }, { tenantId: c, counterpartyTenantId: ho })
    }
  }
  return {
    member: memberScope.length ? { OR: [{ tenantId: { in: memberScope } }, { counterpartyTenantId: { in: memberScope } }] } : null,
    ho: hoPairs.length ? { OR: hoPairs } : null,
  }
}

/**
 * The views with canApprove decided by lib/approvalRights.ts for every
 * submitted transfer with a head office on one side (the CEO, or a Finance
 * delegate covering the company — never its preparer). Other rows keep
 * presentTransfers' flag (the CEO of both companies), which is what
 * assertCanApprove decides for them.
 */
async function withApprovalFlags<T extends { id: string; tenantId: string; counterpartyTenantId: string; status: string; canApprove: boolean }>(req: FastifyRequest, views: T[]): Promise<T[]> {
  const submitted = views.filter((v) => v.status === 'submitted')
  if (submitted.length === 0) return views
  const ids = Array.from(new Set(submitted.flatMap((v) => [v.tenantId, v.counterpartyTenantId])))
  const hos = new Set((await serviceClient.tenant.findMany({ where: { id: { in: ids }, kind: 'head_office' }, select: { id: true } })).map((t) => t.id))
  if (hos.size === 0) return views
  const out: T[] = []
  for (const v of views) {
    if (v.status !== 'submitted' || (!hos.has(v.tenantId) && !hos.has(v.counterpartyTenantId))) { out.push(v); continue }
    const s = await approvalSubject('intercompany_transfer', v.id)
    const ok = !!s && await canApprove(req, approvalInputOf('intercompany_transfer', v.id, s, { ceoOnly: !s.headOfficePair }))
    out.push({ ...v, canApprove: ok })
  }
  return out
}

/**
 * Approve / reject: resolve the transfer on serviceClient (A5), then
 * assertCanApprove — CEO only unless it is a head-office pair. 404 when the
 * caller cannot see it at all.
 */
async function decisionGrant(req: FastifyRequest, id: string, action: 'approve' | 'reject'): Promise<{ grant: ApprovalGrant; ownerTenantId: string | null }> {
  const s = await approvalSubject('intercompany_transfer', id)
  if (!s) throw new NotFoundError('Transfer', id)
  const grant = await assertCanApprove(req, approvalInputOf('intercompany_transfer', id, s, {
    ceoOnly: !s.headOfficePair, entity: 'IntercompanyTransfer', action: `${action} an inter-company transfer`,
  }))
  return { grant, ownerTenantId: s.ownerTenantId }
}

const grantMeta = (g: ApprovalGrant) => ({ decidedVia: g.via, ...(g.via === 'delegation' ? { delegationId: g.delegationId } : {}) })

const conceptShareSchema = z.object({
  conceptId: z.string().min(1),
  cents: zMoneyCents('A brand share', { sign: 'positive' }),
})

const createSchema = z.object({
  kind: z.enum(TRANSFER_KINDS),
  debtorTenantId: z.string().min(1),
  creditorTenantId: z.string().min(1),
  amountCents: zMoneyCents('The transfer', { sign: 'positive' }),
  entryDate: z.string().regex(ISO_DATE, 'YYYY-MM-DD'),
  memo: z.string().trim().min(3).max(300),
  // The box takes a code; a typed "2025 Stipends Payable" is read as 2025 (owner, 2026-12-04: the name typed after the
  // code was refused as "not an active account").
  debtorAccountCode: z.string().trim().min(1).max(120).transform(leadingCode).nullable().optional(),
  creditorAccountCode: z.string().trim().min(1).max(120).transform(leadingCode).nullable().optional(),
  conceptSplit: z.array(conceptShareSchema).max(100).nullable().optional(),
  // The old 'bank' (clients before 2026-10-14) is a bank transfer.
  method: z.preprocess((v) => (v === 'bank' ? 'bank_transfer' : v), z.enum(SETTLEMENT_METHODS).nullable().optional()),
  debtorBankAccountId: z.string().min(1).nullable().optional(),
  creditorBankAccountId: z.string().min(1).nullable().optional(),
  // The payment reference # (required for a settlement — service.ts).
  bankReference: zPaymentRef.nullable().optional(),
  postNow: z.boolean().optional(),
})

const rateSchema = z.object({
  ratePerTripCents: zInt4Cents('The rate per trip'),
  fromPeriod: z.string().regex(ISO_MONTH, 'YYYY-MM'),
  note: z.string().trim().max(300).nullable().optional(),
})

const chargeSchema = z.object({
  month: z.string().regex(ISO_MONTH, 'YYYY-MM').optional(),
  agreementId: z.string().min(1).optional(),
})

const splitShareSchema = z.object({
  tenantId: z.string().min(1),
  percent: z.number().positive().max(100).nullable().optional(),
  amountCents: zMoneyCents('A share', { sign: 'positive' }).nullable().optional(),
})

const splitCreateSchema = z.object({
  sourceEntryId: z.string().min(1).nullable().optional(),
  payrollRunId: z.string().min(1).nullable().optional(),
  mode: z.enum(['percent', 'amount']),
  shares: z.array(splitShareSchema).min(1).max(MAX_SHARES),
  lines: z.array(z.string().min(1)).max(500).nullable().optional(),
  entryDate: z.string().regex(ISO_DATE, 'YYYY-MM-DD').nullable().optional(),
  memo: z.string().trim().min(3).max(300),
})

const writeOffSchema = z.object({
  code: z.enum(LEGACY_CODES),
  reason: z.string().trim().max(500).optional(),
  dryRun: z.boolean().default(true),
  /** A company the caller belongs to; default the active company. */
  tenantId: z.string().min(1).optional(),
})

export async function intercompanyRoutes(fastify: FastifyInstance) {
  // ─── The caller's companies and capabilities ───────────────────────────────
  fastify.get('/companies', { preHandler: requireAuth(...FINANCIALS_VIEWERS) }, async (req) => {
    const su = req.staffUser!
    const rows = await serviceClient.tenant.findMany({
      where: { id: { in: su.memberTenantIds }, deletedAt: null },
      select: { id: true, name: true },
      orderBy: { name: 'asc' },
    })
    // D1: the caller's head offices and the companies each serves through a
    // LIVE link (the pairs they may prepare for, acting as that head office).
    const reach = reachMapOf(req)
    const byHo = new Map<string, string[]>()
    for (const [company, hos] of reach) {
      for (const ho of hos) if (su.memberTenantIds.includes(ho)) byHo.set(ho, [...(byHo.get(ho) ?? []), company])
    }
    const hoNames = byHo.size ? await companyNames([...byHo.keys(), ...[...byHo.values()].flat()]) : new Map<string, string>()
    const headOfficePairs = [...byHo.entries()].map(([ho, companies]) => ({
      headOffice: { id: ho, name: hoNames.get(ho) ?? null },
      companies: companies.map((c) => ({ id: c, name: hoNames.get(c) ?? null })).sort((x, y) => (x.name ?? '').localeCompare(y.name ?? '')),
    }))
    return {
      activeTenantId: su.tenantId,
      companies: rows,
      headOfficePairs,
      can: {
        /** Prepare a transfer (finance, the CEO). */
        prepare: TRANSFER_PREPARERS.includes(su.role),
        /** Approve / reject / reverse, post at once, set fleet rates, Charge now, write off residue — the CEO. */
        decide: isCeo(su.role),
      },
    }
  })

  // ─── Balances ──────────────────────────────────────────────────────────────
  fastify.get<{ Querystring: { asOf?: string } }>('/balances', { preHandler: requireAuth(...FINANCIALS_VIEWERS) }, async (req) => {
    const asOf = asOfParam(req.query.asOf)
    const scope = await resolveTenantScope(req)
    const viewer = actorOf(req)
    const seen = new Set<string>()
    const pairs: Array<{ a: string; b: string }> = []
    const reach = reachMapOf(req)
    for (const self of scope.tenantIds) {
      // A company seen only through the head-office lens: just its pairs with
      // the caller's own head offices.
      const lensOnly = !viewer.memberTenantIds.includes(self)
      const others = lensOnly
        ? (reach.get(self) ?? []).filter((ho) => viewer.memberTenantIds.includes(ho))
        : await counterpartiesOf(serviceClient, self)
      for (const other of others) {
        const key = pairKey(self, other)
        if (seen.has(key)) continue
        seen.add(key)
        // a = the active company when it is a party, else a side the caller
        // belongs to (a head office through the lens), else the in-scope side.
        const a = other === viewer.tenantId ? other : (lensOnly ? other : self)
        pairs.push({ a, b: a === self ? other : self })
      }
    }
    const names = await companyNames(pairs.flatMap((p) => [p.a, p.b]))
    const out = []
    for (const p of pairs) {
      const both = isMemberOfBoth(viewer, p.a, p.b)
      // headOfficePair = one side is a head office of the caller's with a LIVE
      // link to the other (true for the CEO who belongs to both as well).
      const hoPair = isOwnHeadOfficePair(req, p.a, p.b)
      if (both || hoPair) {
        // A member of both, or a head-office member on their own head office's
        // pair with a company it serves (spec §4.8): both sides.
        const bal = await pairBalances(serviceClient, p.a, p.b, asOf)
        out.push({ a: { id: p.a, name: names.get(p.a) ?? null }, b: { id: p.b, name: names.get(p.b) ?? null }, memberOfBoth: both, headOfficePair: hoPair, ...bal })
      } else {
        // Only the side the caller belongs to; the other company's books stay closed to them.
        const s = await sideBalances(serviceClient, p.a, p.b, asOf)
        out.push({
          a: { id: p.a, name: names.get(p.a) ?? null }, b: { id: p.b, name: names.get(p.b) ?? null }, memberOfBoth: false, headOfficePair: false,
          aDueFromB: s.dueFrom, aDueToB: s.dueTo, bDueFromA: null, bDueToA: null, netOwedByA: s.dueTo - s.dueFrom, mismatchCents: null,
        })
      }
    }
    return { asOf: asOf?.toISOString() ?? null, pairs: out }
  })

  // ─── Transfers ─────────────────────────────────────────────────────────────
  fastify.get<{ Querystring: { status?: string; limit?: string } }>('/transfers', { preHandler: requireAuth(...FINANCIALS_VIEWERS) }, async (req) => {
    const q = z.object({
      status: z.enum(STATUSES).optional(),
      limit: z.coerce.number().int().min(1).max(500).default(100),
    }).parse(req.query)
    const scope = await resolveTenantScope(req)
    if (scope.tenantIds.length === 0) return { items: [] }
    const f = transferFilters(req, scope.tenantIds)
    const orderBy = [{ preparedAt: 'desc' as const }, { id: 'desc' as const }]
    const status = q.status ? { status: q.status } : {}
    const [mine, ho] = await Promise.all([
      f.member ? prisma.intercompanyTransfer.findMany({ where: { ...status, ...f.member }, orderBy, take: q.limit }) : [],
      f.ho ? serviceClient.intercompanyTransfer.findMany({ where: { ...status, ...f.ho }, orderBy, take: q.limit }) : [],
    ])
    const byId = new Map<string, TransferRow>()
    for (const r of [...mine, ...ho]) byId.set(r.id, r)
    const rows = [...byId.values()]
      .sort((x, y) => y.preparedAt.getTime() - x.preparedAt.getTime() || (y.id < x.id ? -1 : y.id > x.id ? 1 : 0))
      .slice(0, q.limit)
    return { items: await withApprovalFlags(req, await presentTransfers(rows, actorOf(req))) }
  })

  fastify.get<{ Params: { id: string } }>('/transfers/:id', { preHandler: requireAuth(...FINANCIALS_VIEWERS) }, async (req) => {
    const scope = await resolveTenantScope(req)
    const f = transferFilters(req, scope.tenantIds)
    const t = (f.member ? await prisma.intercompanyTransfer.findFirst({ where: { id: req.params.id, ...f.member } }) : null)
      ?? (f.ho ? await serviceClient.intercompanyTransfer.findFirst({ where: { id: req.params.id, ...f.ho } }) : null)
    if (!t) throw new NotFoundError('Transfer', req.params.id)
    return (await withApprovalFlags(req, await presentTransfers([t], actorOf(req))))[0]
  })

  fastify.post('/transfers', { preHandler: requireAuth(...TRANSFER_PREPARERS) }, async (req, reply) => {
    const body = createSchema.parse(req.body)
    // Both companies' member, or (D1) a head-office member acting as the head
    // office for a company it serves through a live link.
    await assertPairPreparer(req, body.debtorTenantId, body.creditorTenantId, { what: 'transfer' })
    if (body.postNow && !isCeo(req.staffUser!.role)) {
      throw new ForbiddenError('Only the CEO can post a transfer at once — submit it for approval instead')
    }
    // Posting at once writes BOTH books: it needs membership of both companies,
    // as before. The head-office preparer path (a served company the caller is
    // not a member of) may only submit for approval.
    if (body.postNow && !isMemberOfBoth(req.staffUser!, body.debtorTenantId, body.creditorTenantId)) {
      throw new AppError('NOT_IN_BOTH_COMPANIES', 'Only someone who belongs to both companies can post a transfer at once — submit it for approval instead', 403)
    }
    const row = await createTransfer(actorOf(req), body, { postNow: body.postNow })
    const [view] = await withApprovalFlags(req, await presentTransfers([row], actorOf(req)))
    await auditBoth(req, [row.tenantId, row.counterpartyTenantId], body.postNow ? 'intercompany.transfer.post' : 'intercompany.transfer.submit', 'IntercompanyTransfer', row.id, view)
    // The bell (queued, after the write): a submitted transfer waits for its approver.
    if (row.status === 'submitted') approvalWaiting('intercompany_transfer', row.id, { round: `submit:${row.preparedAt.toISOString()}`, actorId: req.staffUser!.id })
    return reply.status(201).send({ ...view, referenceUsedBefore: await referenceUsesOfPair(row, req.staffUser!.memberTenantIds) })
  })

  // Any staff role reaches the handler (the '/accounting' module gate still
  // applies); assertCanApprove decides — the CEO of both companies, or on a
  // head-office pair a Finance delegate covering the company.
  fastify.post<{ Params: { id: string } }>('/transfers/:id/approve', { preHandler: requireAuth() }, async (req) => {
    const body = z.object({ note: z.string().trim().max(500).nullable().optional() }).parse(req.body ?? {})
    const { grant, ownerTenantId } = await decisionGrant(req, req.params.id, 'approve')
    const row = await approveTransfer(actorOf(req), req.params.id, body.note ?? null, { grant })
    const [view] = await presentTransfers([row], actorOf(req))
    await auditBoth(req, [row.tenantId, row.counterpartyTenantId], 'intercompany.transfer.approve', 'IntercompanyTransfer', row.id, view, grantMeta(grant))
    await auditApproval(req, { type: 'intercompany_transfer', id: row.id, tenantId: ownerTenantId, decision: 'approve', grant, entity: 'IntercompanyTransfer' })
    return view
  })

  fastify.post<{ Params: { id: string } }>('/transfers/:id/reject', { preHandler: requireAuth() }, async (req) => {
    const body = z.object({ note: z.string().trim().min(3).max(500) }).parse(req.body ?? {})
    const { grant, ownerTenantId } = await decisionGrant(req, req.params.id, 'reject')
    const row = await rejectTransfer(actorOf(req), req.params.id, body.note, { grant })
    const [view] = await presentTransfers([row], actorOf(req))
    await auditBoth(req, [row.tenantId, row.counterpartyTenantId], 'intercompany.transfer.reject', 'IntercompanyTransfer', row.id, view, grantMeta(grant))
    await auditApproval(req, { type: 'intercompany_transfer', id: row.id, tenantId: ownerTenantId, decision: 'reject', grant, entity: 'IntercompanyTransfer', metadata: { note: body.note } })
    return view
  })

  fastify.post<{ Params: { id: string } }>('/transfers/:id/reverse', { preHandler: requireAuth(...ADMIN_ONLY) }, async (req) => {
    const body = z.object({ reason: z.string().trim().min(10).max(500) }).parse(req.body ?? {})
    await transferInWriteScope(req, req.params.id)
    const row = await reverseTransfer(actorOf(req), req.params.id, body.reason)
    const [view] = await presentTransfers([row], actorOf(req))
    await auditBoth(req, [row.tenantId, row.counterpartyTenantId], 'intercompany.transfer.reverse', 'IntercompanyTransfer', row.id, view, { reason: body.reason })
    return view
  })

  // ─── Shared fleet ──────────────────────────────────────────────────────────
  fastify.get<{ Querystring: { from?: string; to?: string } }>('/fleet', { preHandler: requireAuth(...FINANCIALS_VIEWERS) }, async (req) => {
    const current = monthOf(new Date())
    const q = z.object({
      from: z.string().regex(ISO_MONTH).optional(),
      to: z.string().regex(ISO_MONTH).optional(),
    }).parse(req.query)
    const to = q.to ?? current
    const from = q.from ?? addMonths(to, -5)
    if (from > to) throw new AppError('INVALID_RANGE', 'from is after to', 422)
    const months = monthsBetween(from, to).slice(-24)
    const scope = await resolveTenantScope(req)
    if (scope.tenantIds.length === 0) return { from, to, agreements: [] }
    const viewer = actorOf(req)
    const agreements = await prisma.fleetAgreement.findMany({
      where: { OR: [{ providerTenantId: { in: scope.tenantIds } }, { clientTenantId: { in: scope.tenantIds } }] },
      orderBy: { createdAt: 'asc' },
    })
    const names = await companyNames(agreements.flatMap((a) => [a.providerTenantId, a.clientTenantId]))
    const out = []
    for (const ag of agreements) {
      const both = isMemberOfBoth(viewer, ag.providerTenantId, ag.clientTenantId)
      const seesClient = viewer.memberTenantIds.includes(ag.clientTenantId)
      const [rates, rows] = await Promise.all([ratesOf(serviceClient, ag.id), fleetMonths(serviceClient, ag, months)])
      const setters = await serviceClient.user.findMany({ where: { id: { in: rates.map((r) => r.setById) } }, select: { id: true, name: true } })
      const conceptIds = seesClient ? Array.from(new Set(rows.flatMap((r) => r.byBrand.map((b) => b.conceptId)))) : []
      const concepts = conceptIds.length ? await serviceClient.concept.findMany({ where: { id: { in: conceptIds } }, select: { id: true, name: true } }) : []
      out.push({
        id: ag.id,
        isActive: ag.isActive,
        provider: { id: ag.providerTenantId, name: names.get(ag.providerTenantId) ?? null },
        client: { id: ag.clientTenantId, name: names.get(ag.clientTenantId) ?? null },
        memberOfBoth: both,
        canDecide: both && isCeo(viewer.role),
        rates: rates.map((r) => ({ ...r, createdAt: r.createdAt.toISOString(), setByName: setters.find((u) => u.id === r.setById)?.name ?? null })),
        months: rows.map((r) => ({
          ...r,
          // A client brand's name only to members of the client company.
          byBrand: seesClient ? r.byBrand.map((b) => ({ ...b, conceptName: concepts.find((c) => c.id === b.conceptId)?.name ?? null })) : [],
        })),
      })
    }
    return { from, to, agreements: out }
  })

  fastify.put<{ Params: { agreementId: string } }>('/fleet/:agreementId/rate', { preHandler: requireAuth(...ADMIN_ONLY) }, async (req) => {
    const body = rateSchema.parse(req.body)
    const members = req.staffUser!.memberTenantIds
    const ag = await prisma.fleetAgreement.findFirst({
      where: { id: req.params.agreementId, OR: [{ providerTenantId: { in: members } }, { clientTenantId: { in: members } }] },
    })
    if (!ag) throw new NotFoundError('Fleet agreement', req.params.agreementId)
    await assertBothSidesOwned(req, ag.providerTenantId, ag.clientTenantId, { what: 'fleet rate' })
    const rate = await setFleetRate(actorOf(req), ag.id, { ratePerTripCents: body.ratePerTripCents, fromPeriod: body.fromPeriod, note: body.note ?? null })
    const view = { ...rate, createdAt: rate.createdAt.toISOString() }
    await auditBoth(req, [ag.providerTenantId, ag.clientTenantId], 'intercompany.fleet_rate.set', 'FleetRate', rate.id, view, { agreementId: ag.id })
    return view
  })

  fastify.post('/fleet/charge', { preHandler: requireAuth(...ADMIN_ONLY) }, async (req) => {
    const body = chargeSchema.parse(req.body ?? {})
    const viewer = actorOf(req)
    if (body.month) {
      assertMonth(body.month)
      if (!isMonthEnded(body.month)) throw new AppError('MONTH_NOT_ENDED', 'That month has not ended yet — a month is charged after its last day', 422)
    }
    let agreements: Array<{ id: string; providerTenantId: string; clientTenantId: string }>
    if (body.agreementId) {
      const ag = await prisma.fleetAgreement.findFirst({
        where: { id: body.agreementId, OR: [{ providerTenantId: { in: viewer.memberTenantIds } }, { clientTenantId: { in: viewer.memberTenantIds } }] },
        select: { id: true, providerTenantId: true, clientTenantId: true },
      })
      if (!ag) throw new NotFoundError('Fleet agreement', body.agreementId)
      await assertBothSidesOwned(req, ag.providerTenantId, ag.clientTenantId, { what: 'fleet charge' })
      agreements = [ag]
    } else {
      // Every agreement the CEO may charge: both companies theirs, the active one a party.
      const active = activeTenantId(req, 'a fleet charge is made from one of its two companies')
      const rows = await prisma.fleetAgreement.findMany({
        where: { OR: [{ providerTenantId: active }, { clientTenantId: active }] },
        select: { id: true, providerTenantId: true, clientTenantId: true },
      })
      agreements = rows.filter((a) => isMemberOfBoth(viewer, a.providerTenantId, a.clientTenantId))
    }

    // What to charge: the month asked for, else every ended month still due.
    const lastEnded = addMonths(monthOf(new Date()), -1)
    const targets: Array<{ ag: (typeof agreements)[number]; month: string }> = []
    for (const ag of agreements) {
      if (body.month) { targets.push({ ag, month: body.month }); continue }
      const rates = await ratesOf(serviceClient, ag.id)
      const first = rates.length ? rates[rates.length - 1]!.fromPeriod : null
      if (!first) continue
      const floor = addMonths(lastEnded, -(CHARGE_NOW_MAX_MONTHS - 1))
      const months = monthsBetween(first > floor ? first : floor, lastEnded)
      for (const m of await fleetMonths(serviceClient, ag, months)) if (m.status === 'due') targets.push({ ag, month: m.month })
    }

    const single = !!body.month && !!body.agreementId
    const results: Array<FleetChargeResult & { agreementId: string; month: string; error?: { code: string; message: string } }> = []
    for (const t of targets) {
      try {
        const r = await chargeFleetMonth(t.ag.id, t.month, { postedBy: viewer.id })
        results.push({ agreementId: t.ag.id, month: t.month, ...r })
        if (r.charged && r.transferId) {
          await auditBoth(req, [t.ag.providerTenantId, t.ag.clientTenantId], 'intercompany.fleet.charge', 'IntercompanyTransfer', r.transferId,
            { agreementId: t.ag.id, month: t.month, amountCents: r.amountCents, trips: r.trips })
        }
      } catch (err) {
        if (single) throw err
        const e = err instanceof AppError ? { code: err.code, message: err.message } : { code: 'ERROR', message: (err as Error).message }
        results.push({ agreementId: t.ag.id, month: t.month, charged: false, error: e })
      }
    }
    return { charged: results.filter((r) => r.charged).length, results }
  })

  // ─── Tie-out and the legacy residue ───────────────────────────────────────
  fastify.get<{ Querystring: { asOf?: string } }>('/tie-out', { preHandler: requireAuth(...FINANCIALS_VIEWERS) }, async (req) => {
    const asOf = asOfParam(req.query.asOf) ?? new Date()
    const scope = await resolveTenantScope(req)
    const names = await companyNames(scope.tenantIds)
    const viewer = actorOf(req)
    const companies = []
    for (const tenantId of scope.tenantIds) {
      // One after the other: the first read of a company's loyalty settings
      // may write its defaults, and two at once would race.
      const tieOut = await controlTieOut(prisma, tenantId, asOf)
      const legacy = []
      for (const code of LEGACY_CODES) legacy.push(await legacyDifference(prisma, tenantId, code))
      companies.push({
        tenantId, name: names.get(tenantId) ?? null, tieOut, legacy,
        canWriteOff: isCeo(viewer.role) && viewer.memberTenantIds.includes(tenantId),
      })
    }
    return { asOf: asOf.toISOString(), companies }
  })

  // ─── Cost splits (owner, 2026-11-07) ───────────────────────────────────────
  const splitInclude = { shares: true } as const
  /** The splits the caller sees: its in-scope member companies as the source, or as a receiver. */
  const splitScope = async (req: FastifyRequest): Promise<Prisma.CostSplitWhereInput> => {
    const scope = await resolveTenantScope(req)
    const ids = scope.tenantIds.filter((t) => req.staffUser!.memberTenantIds.includes(t))
    return { OR: [{ tenantId: { in: ids } }, { shares: { some: { tenantId: { in: ids } } } }] }
  }
  const announceSplit = (req: FastifyRequest, splitId: string, tenantIds: string[], what: 'posted' | 'reversed', body: string) => {
    const actorId = req.staffUser!.id
    queueStaffNotify(async () => {
      const names = await companyNames(tenantIds)
      const rows = []
      for (const tenantId of Array.from(new Set(tenantIds))) {
        for (const userId of await ceoIdsOf(tenantId)) {
          rows.push({
            userId, tenantId, kind: `cost_split.${what}` as const, severity: what === 'posted' ? 'info' as const : 'warning' as const,
            title: `Cost split ${what}: ${tenantIds.map((t) => names.get(t) ?? '?').join(' / ')}`.slice(0, 140),
            body: body.slice(0, 500), link: `/accounting/intercompany?split=${splitId}`,
            entityType: 'CostSplit', entityId: splitId, actorId, dedupeKey: `cost_split.${what}:${splitId}:${tenantId}`,
          })
        }
      }
      await notifyStaffMany(rows)
    })
  }

  fastify.get('/splits', { preHandler: requireAuth(...FINANCIALS_VIEWERS) }, async (req) => {
    const q = z.object({
      sourceEntryId: z.string().min(1).optional(),
      payrollRunId: z.string().min(1).optional(),
      status: z.enum(['posted', 'reversed']).optional(),
      limit: z.coerce.number().int().min(1).max(500).default(100),
    }).parse(req.query)
    const where: Prisma.CostSplitWhereInput = {
      AND: [await splitScope(req)],
      ...(q.sourceEntryId && { sourceEntryId: q.sourceEntryId }),
      ...(q.payrollRunId && { payrollRunId: q.payrollRunId }),
      ...(q.status && { status: q.status }),
    }
    const rows = await serviceClient.costSplit.findMany({ where, include: splitInclude, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], take: q.limit })
    return { items: await presentSplits(rows as SplitRow[], actorOf(req)) }
  })

  fastify.get('/splits/preview', { preHandler: requireAuth(...FINANCIALS_VIEWERS) }, async (req) => {
    const q = z.object({ sourceEntryId: z.string().min(1).optional(), payrollRunId: z.string().min(1).optional() }).parse(req.query)
    const su = req.staffUser!
    let src
    try {
      src = await resolveSource(serviceClient, su, q)
    } catch (err) {
      // A payroll not approved / not booked is a preview answer, not an error page.
      if (err instanceof AppError && (err.code === 'PAYROLL_NOT_APPROVED' || err.code === 'PAYROLL_NOT_BOOKED')) {
        return { source: null, lines: [], baseCents: 0, companies: [], liveSplit: null, canSplit: false, blocker: { code: err.code, message: err.message } }
      }
      throw err
    }
    const companies = await serviceClient.tenant.findMany({
      where: { id: { in: su.memberTenantIds.filter((t) => t !== src.tenantId) }, kind: 'company', deletedAt: null },
      select: { id: true, name: true }, orderBy: { name: 'asc' },
    })
    const live = await serviceClient.costSplit.findFirst({ where: { sourceEntryId: src.entryId, status: 'posted' }, include: splitInclude })
    const [liveView] = live ? await presentSplits([live as SplitRow], actorOf(req)) : [null]
    const sourceCompany = await serviceClient.tenant.findUnique({ where: { id: src.tenantId }, select: { name: true, kind: true } })
    const conceptIds = Array.from(new Set(src.lines.map((l) => l.conceptId).filter((x): x is string => !!x)))
    const concepts = conceptIds.length ? await serviceClient.concept.findMany({ where: { id: { in: conceptIds } }, select: { id: true, name: true } }) : []
    const cName = new Map(concepts.map((c) => [c.id, c.name]))
    let blocker: { code: string; message: string } | null = null
    if (!(COST_SPLITTERS as readonly string[]).includes(su.role)) blocker = { code: 'FORBIDDEN', message: 'Only the CEO or finance splits a cost' }
    else if (!src.splittable) blocker = { code: src.live ? 'SOURCE_NOT_SPLITTABLE' : 'SOURCE_REVERSED', message: src.notSplittableReason! }
    else if (sourceCompany?.kind !== 'company') blocker = { code: 'HEAD_OFFICE_NOT_SPLIT', message: 'A head office\'s costs move only through the monthly recharge run' }
    else if (live) blocker = { code: 'ALREADY_SPLIT', message: 'This entry is already split — reverse that split first to split it again' }
    else if (companies.length === 0) blocker = { code: 'NO_OTHER_COMPANY', message: 'You belong to no other company to split to' }
    return {
      source: {
        kind: src.kind, entryId: src.entryId, payrollRunId: src.payrollRunId, payrollPeriod: src.payrollPeriod,
        tenantId: src.tenantId, companyName: sourceCompany?.name ?? null, reference: src.reference, voucherNo: src.voucherNo,
        description: src.description, entryDate: src.entryDate.toISOString(), live: src.live,
      },
      lines: src.lines.map((l) => ({ ...l, conceptName: l.conceptId ? cName.get(l.conceptId) ?? null : null })),
      baseCents: src.lines.reduce((s, l) => s + l.amountCents, 0),
      companies,
      liveSplit: liveView,
      canSplit: blocker === null,
      blocker,
    }
  })

  fastify.get<{ Params: { id: string } }>('/splits/:id', { preHandler: requireAuth(...FINANCIALS_VIEWERS) }, async (req) => {
    const row = await serviceClient.costSplit.findFirst({ where: { id: req.params.id, AND: [await splitScope(req)] }, include: splitInclude })
    if (!row) throw new NotFoundError('Cost split', req.params.id)
    return (await presentSplits([row as SplitRow], actorOf(req)))[0]
  })

  // Settlements "through an account" that sit against a split's shares (owner, 2026-12-11: "I updated the split but
  // it's not updated in wages payable and due to flipd accounts" → "Yes build it"). A split moves the COST; moving the
  // payable was a separate settlement, raised for the OLD share. Listed per receiving company with what the share is
  // now, so a stale one is seen and replaced in one step (below). Read only; the split's own scope.
  fastify.get<{ Params: { id: string } }>('/splits/:id/settlements', { preHandler: requireAuth(...FINANCIALS_VIEWERS) }, async (req) => {
    const split = await serviceClient.costSplit.findFirst({ where: { id: req.params.id, AND: [await splitScope(req)] }, include: { shares: true } })
    if (!split) throw new NotFoundError('Cost split', req.params.id)
    const names = await companyNames([split.tenantId, ...split.shares.map((x) => x.tenantId)])
    const members = new Set(req.staffUser!.memberTenantIds ?? [])
    const out = []
    for (const sh of split.shares) {
      const rows = await serviceClient.intercompanyTransfer.findMany({
        where: { OR: [{ tenantId: sh.tenantId, counterpartyTenantId: split.tenantId }, { tenantId: split.tenantId, counterpartyTenantId: sh.tenantId }], kind: 'settlement', method: ACCOUNT_SETTLEMENT, status: { in: ['posted', 'submitted'] } },
        orderBy: { entryDate: 'desc' }, take: 10,
      })
      const shareCents = split.status === 'posted' ? toCents(sh.amountCents) : 0
      out.push({
        tenantId: sh.tenantId, companyName: names.get(sh.tenantId) ?? '?', shareCents,
        // The CEO or finance (owner, 2026-12-11: "Let the finance fix also"), a member of both companies.
        canReplace: (COST_SPLITTERS as readonly string[]).includes(req.staffUser!.role) && members.has(sh.tenantId) && members.has(split.tenantId),
        settlements: rows.map((t) => ({
          id: t.id, amountCents: toCents(t.amountCents), entryDate: fmtPktDate(t.entryDate), memo: t.memo, status: t.status,
          debtorAccountCode: t.debtorAccountCode, creditorAccountCode: t.creditorAccountCode,
          differs: toCents(t.amountCents) !== shareCents,
        })),
      })
    }
    return { splitId: split.id, splitStatus: split.status, sourceCompanyName: names.get(split.tenantId) ?? '?', shares: out }
  })

  // Replace a posted settlement "through an account" with the same one for another amount — ONE step for the CEO:
  // the old one is reversed in both books (the engine's own reversal), then the same settlement (companies, accounts,
  // memo, date) is posted for `amountCents`. Each half is the existing engine; if the new one is refused after the
  // reversal the answer says so (409 OLD_REVERSED_NEW_FAILED) and nothing is left half-booked.
  fastify.post<{ Params: { id: string } }>('/transfers/:id/replace-amount', { preHandler: requireAuth(...(COST_SPLITTERS as unknown as UserRole[])) }, async (req, reply) => {
    const body = z.object({ amountCents: z.number().int().positive(), reason: z.string().trim().min(10).max(500) }).parse(req.body ?? {})
    const old = await transferInWriteScope(req, req.params.id)
    if (!isMemberOfBoth(req.staffUser!, old.tenantId, old.counterpartyTenantId)) {
      throw new AppError('NOT_IN_BOTH_COMPANIES', 'Only someone who belongs to both companies can replace this settlement', 403)
    }
    if (old.kind !== 'settlement' || old.method !== ACCOUNT_SETTLEMENT) {
      throw new AppError('NOT_AN_ACCOUNT_SETTLEMENT', 'Only a settlement through an account (no money moved) is replaced here', 422)
    }
    if (old.status !== 'posted') {
      throw new AppError('NOT_POSTED', `This settlement is ${old.status} — ${old.status === 'submitted' ? 'reject it and raise it again for the right amount' : 'there is nothing to replace'}`, 409)
    }
    if (toCents(old.amountCents) === body.amountCents) throw new AppError('NOTHING_TO_CHANGE', 'The settlement is already for this amount', 422)
    const reversed = await reverseTransfer(actorOf(req), old.id, body.reason)
    const [oldView] = await presentTransfers([reversed], actorOf(req))
    await auditBoth(req, [old.tenantId, old.counterpartyTenantId], 'intercompany.transfer.reverse', 'IntercompanyTransfer', old.id, oldView, { reason: body.reason, replacedWithCents: body.amountCents })
    let row: TransferRow
    try {
      row = await createTransfer(actorOf(req), {
        kind: 'settlement', debtorTenantId: old.tenantId, creditorTenantId: old.counterpartyTenantId, amountCents: body.amountCents,
        entryDate: fmtPktDate(old.entryDate), memo: old.memo, method: ACCOUNT_SETTLEMENT,
        debtorAccountCode: old.debtorAccountCode, creditorAccountCode: old.creditorAccountCode, bankReference: old.bankReference,
      }, { postNow: true })
    } catch (e) {
      throw new AppError('OLD_REVERSED_NEW_FAILED', `The old settlement was reversed, but the new one was refused: ${e instanceof Error ? e.message : 'unknown reason'}. Raise it by hand under Inter-company → New transfer.`, 409)
    }
    const [view] = await presentTransfers([row], actorOf(req))
    await auditBoth(req, [row.tenantId, row.counterpartyTenantId], 'intercompany.transfer.post', 'IntercompanyTransfer', row.id, view, { replaces: old.id, reason: body.reason })
    // Finance does it at once; each company's CEO(s) are told on the bell.
    if (!isCeo(req.staffUser!.role)) {
      const actorId = req.staffUser!.id; const who = req.staffUser!.name ?? 'Finance'
      const pair = [row.tenantId, row.counterpartyTenantId]
      queueStaffNotify(async () => {
        const names = await companyNames(pair)
        const rows = []
        for (const tenantId of pair) for (const userId of await ceoIdsOf(tenantId)) rows.push({
          userId, tenantId, kind: 'intercompany.settlement_replaced' as const, severity: 'info' as const,
          title: `Settlement replaced: ${pair.map((t) => names.get(t) ?? '?').join(' / ')}`.slice(0, 140),
          body: `${who} reversed a settlement through an account of ${fmtPkrCents(toCents(old.amountCents))} and raised it again for ${fmtPkrCents(body.amountCents)}. Reason: ${body.reason}`.slice(0, 500),
          link: '/accounting/intercompany', entityType: 'IntercompanyTransfer', entityId: row.id, actorId,
          dedupeKey: `intercompany.settlement_replaced:${row.id}:${tenantId}`,
        })
        await notifyStaffMany(rows)
      })
    }
    return reply.status(201).send({ reversed: oldView, posted: view })
  })

  fastify.post('/splits', { preHandler: requireAuth(...(COST_SPLITTERS as unknown as UserRole[])) }, async (req, reply) => {
    const body = splitCreateSchema.parse(req.body)
    const res = await createCostSplit(actorOf(req), body)
    const row = await serviceClient.costSplit.findUniqueOrThrow({ where: { id: res.splitId }, include: splitInclude })
    const [view] = await presentSplits([row as SplitRow], actorOf(req))
    const all = [res.sourceTenantId, ...res.tenantIds]
    await auditBoth(req, all, 'cost_split.post', 'CostSplit', res.splitId, view, {
      actorRole: req.staffUser!.role, sourceEntryId: row.sourceEntryId, payrollRunId: row.payrollRunId, createdAccounts: res.createdAccounts,
    })
    const names = await companyNames(all)
    const pkr = (c: number) => `PKR ${(c / 100).toLocaleString('en-PK', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
    announceSplit(req, res.splitId, all, 'posted',
      `${req.staffUser!.name ?? 'Finance'} split ${pkr(view!.splitCents)} of ${view!.payrollPeriod ? `payroll ${view!.payrollPeriod}` : 'an expense'} booked by ${names.get(res.sourceTenantId) ?? '?'}: ${view!.shares.map((s) => `${s.companyName ?? '?'} ${pkr(s.amountCents)}`).join(', ')}. ${row.memo}`)
    return reply.status(201).send(view)
  })

  fastify.post<{ Params: { id: string } }>('/splits/:id/reverse', { preHandler: requireAuth(...(COST_SPLITTERS as unknown as UserRole[])) }, async (req) => {
    const body = z.object({ reason: z.string().trim().min(10).max(500) }).parse(req.body ?? {})
    const res = await reverseCostSplit(actorOf(req), req.params.id, body.reason)
    const row = await serviceClient.costSplit.findUniqueOrThrow({ where: { id: req.params.id }, include: splitInclude })
    const [view] = await presentSplits([row as SplitRow], actorOf(req))
    const all = [res.sourceTenantId, ...res.tenantIds]
    await auditBoth(req, all, 'cost_split.reverse', 'CostSplit', row.id, view, { actorRole: req.staffUser!.role, reason: body.reason })
    announceSplit(req, row.id, all, 'reversed', `${req.staffUser!.name ?? 'Finance'} reversed a cost split. Reason: ${body.reason}`)
    return view
  })

  fastify.post('/legacy-writeoff', { preHandler: requireAuth(...ADMIN_ONLY) }, async (req) => {
    const body = writeOffSchema.parse(req.body ?? {})
    const su = req.staffUser!
    const tenantId = body.tenantId ?? activeTenantId(req, 'the write-off is booked in one company')
    if (!su.memberTenantIds.includes(tenantId)) throw new NotFoundError('Company', tenantId)
    const reason = body.reason?.trim() ?? ''
    if (!body.dryRun && reason.length < 10) {
      throw new AppError('REASON_REQUIRED', 'Say why the residue is written off (at least 10 characters)', 422)
    }
    const res = await writeOffLegacy(tenantId, body.code as LegacyCode, reason, su.id, body.dryRun)
    if (!body.dryRun) {
      await audit({
        category: 'accounting', action: 'legacy.cross_company_writeoff', entity: 'JournalEntry', entityId: res.entryId ?? null,
        userId: su.id, userEmail: su.email, tenantId,
        after: { code: res.code, splitAt: res.splitAt, differenceCents: res.differenceCents, lines: res.lines },
        metadata: { reason },
      })
    }
    return res
  })
}
