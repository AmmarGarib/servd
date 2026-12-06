// "Sent by you — still waiting" (owner, 2026-12-06: "How can i see all pending approvals i have sent to CEO from
// Finance?" → "Yes, build it"). The inbox lists what waits on the CALLER; nothing listed what the caller raised or
// passed on that somebody else has not decided yet.
//
// GET /approvals/sent — every item the caller RAISED or PASSED ON (finance's check / approval) that is still waiting
// on the next person, oldest first: what it is, its number, company, amount, when it was sent, who it waits on, and
// a link to its own screen (where Pull back / Withdraw live — this list decides nothing).
//
// READ ONLY over each module's own table; no new store, no second approval engine. A new approval type whose items a
// person sends on adds a reader here in the same change.
//
// Company separation: only rows whose company is one the caller BELONGS to (memberTenantIds; an empty list denies),
// and only rows the caller's own id is stamped on. Read on the service client on purpose, like decided.ts: it is the
// caller's own outbox across all their companies, whatever company is in view.

import type { FastifyInstance } from 'fastify'
import { requireAuth, ALL_STAFF } from '../auth/middleware.js'
import { serviceClient } from '../../lib/prisma.js'
import { toCents } from '../../lib/money.js'

export interface SentRow {
  key: string; type: string; typeLabel: string; id: string
  tenantId: string; company: string | null
  title: string; amountCents: number | null
  /** 'raised' = the caller made it; 'passed_on' = the caller checked / approved it and sent it up. */
  yourPart: 'raised' | 'passed_on'
  waitingOn: 'ceo' | 'finance'
  sentAt: string | null
  link: string
}

const iso = (d: Date | null | undefined) => (d ? d.toISOString() : null)
const short = (s: string | null | undefined, n = 80) => (s ? (s.length > n ? `${s.slice(0, n)}…` : s) : '')
const day = (d: Date) => d.toISOString().slice(0, 10)

export async function sentRoutes(fastify: FastifyInstance) {
  fastify.get('/sent', { preHandler: requireAuth(...ALL_STAFF) }, async (req): Promise<SentRow[]> => {
    const su = req.staffUser!
    const me = su.id
    const members = [...new Set(su.memberTenantIds ?? [])]
    if (members.length === 0) return []
    const inMine = { in: members }
    const db = serviceClient
    const rows: SentRow[] = []
    const push = (r: Omit<SentRow, 'key' | 'company'>) => rows.push({ ...r, key: `${r.type}:${r.id}`, company: null })

    const [vouchers, payroll, stipends, grns, transfers, journals, recons, corrections, reopens, merges, voids, assets, pos] = await Promise.all([
      db.cashVoucher.findMany({
        where: { tenantId: inMine, OR: [
          { status: { in: ['submitted', 'draft'] }, OR: [{ preparedById: me }, { submittedById: me }] },
          { status: { in: ['finance_approved', 'hod_signed'] }, OR: [{ preparedById: me }, { submittedById: me }, { financeApprovedById: me }] },
        ] },
        select: { id: true, tenantId: true, number: true, purpose: true, amountCents: true, status: true, preparedById: true, submittedById: true, submittedAt: true, financeApprovedAt: true, createdAt: true },
        take: 300,
      }),
      db.hrPayrollRun.findMany({
        where: { tenantId: inMine, OR: [
          { status: 'finance_review', sentToFinanceById: me },
          { status: 'finance_checked', OR: [{ financeCheckedById: me }, { sentToFinanceById: me }] },
        ] },
        select: { id: true, tenantId: true, period: true, status: true, sentToFinanceById: true, sentToFinanceAt: true, financeCheckedAt: true },
        take: 100,
      }),
      db.internPayrollRun.findMany({
        where: { tenantId: inMine, OR: [
          { status: 'finance_review', sentToFinanceById: me },
          { status: 'finance_checked', OR: [{ financeCheckedById: me }, { sentToFinanceById: me }] },
        ] },
        select: { id: true, tenantId: true, period: true, status: true, sentToFinanceById: true, sentToFinanceAt: true, financeCheckedAt: true },
        take: 100,
      }),
      db.goodsReceipt.findMany({
        where: { tenantId: inMine, OR: [
          { grnStatus: 'finance_review', receivedById: me },
          { grnStatus: 'ceo_review', OR: [{ financeCheckedById: me }, { receivedById: me }] },
        ] },
        select: { id: true, tenantId: true, grnNumber: true, grnStatus: true, receivedById: true, receivedAt: true, financeCheckedAt: true },
        take: 300,
      }),
      db.intercompanyTransfer.findMany({
        where: { tenantId: inMine, status: 'submitted', preparedById: me },
        select: { id: true, tenantId: true, kind: true, amountCents: true, preparedAt: true }, take: 200,
      }),
      db.journalRequest.findMany({
        where: { tenantId: inMine, status: 'submitted', OR: [{ preparedById: me }, { submittedById: me }] },
        select: { id: true, tenantId: true, kind: true, description: true, totalCents: true, submittedAt: true, preparedAt: true }, take: 200,
      }),
      db.bankReconciliation.findMany({
        where: { tenantId: inMine, status: 'submitted', OR: [{ preparedById: me }, { submittedById: me }] },
        select: { id: true, tenantId: true, periodFrom: true, periodTo: true, submittedAt: true }, take: 100,
      }),
      db.shiftCorrection.findMany({
        where: { tenantId: inMine, status: 'submitted', requestedById: me },
        select: { id: true, tenantId: true, reason: true, createdAt: true }, take: 100,
      }),
      db.periodReopenRequest.findMany({
        where: { tenantId: inMine, status: 'pending', requestedById: me },
        select: { id: true, tenantId: true, reason: true, createdAt: true }, take: 50,
      }),
      db.accountMerge.findMany({
        where: { tenantId: inMine, status: 'pending', requestedById: me },
        select: { id: true, tenantId: true, reason: true, createdAt: true }, take: 50,
      }),
      db.cashVoucherVoidRequest.findMany({
        where: { tenantId: inMine, status: 'pending', requestedById: me },
        select: { id: true, tenantId: true, reason: true, createdAt: true }, take: 100,
      }),
      db.fixedAssetEvent.findMany({
        where: { tenantId: inMine, status: 'pending', requestedById: me },
        select: { id: true, tenantId: true, kind: true, reason: true, amountCents: true, requestedAt: true }, take: 200,
      }),
      db.purchaseOrder.findMany({
        where: { status: 'pending_approval', supplier: { tenantId: inMine }, OR: [{ createdBy: me }, { submittedById: me }] },
        select: { id: true, reference: true, totalCents: true, submittedAt: true, createdAt: true, supplier: { select: { tenantId: true, name: true, systemKind: true } } },
        take: 200,
      }),
    ])

    for (const v of vouchers) {
      const atCeo = v.status === 'finance_approved' || v.status === 'hod_signed'
      const raised = v.preparedById === me || v.submittedById === me
      push({
        type: 'cash_voucher', typeLabel: 'Cash voucher', id: v.id, tenantId: v.tenantId,
        title: `${v.number}${v.purpose ? ` — ${short(v.purpose)}` : ''}`, amountCents: toCents(v.amountCents),
        yourPart: raised ? 'raised' : 'passed_on', waitingOn: atCeo ? 'ceo' : 'finance',
        sentAt: iso(atCeo ? (v.financeApprovedAt ?? v.submittedAt ?? v.createdAt) : (v.submittedAt ?? v.createdAt)),
        link: '/finance/cash-vouchers',
      })
    }
    for (const [list, type, typeLabel, link] of [[payroll, 'payroll_run', 'Payroll', '/hr/payroll'], [stipends, 'intern_payroll', 'Intern stipends', '/hr/interns']] as const) {
      for (const r of list) {
        const atCeo = r.status === 'finance_checked'
        push({
          type, typeLabel, id: r.id, tenantId: r.tenantId, title: `${typeLabel} ${r.period}`, amountCents: null,
          yourPart: r.sentToFinanceById === me ? 'raised' : 'passed_on', waitingOn: atCeo ? 'ceo' : 'finance',
          sentAt: iso(atCeo ? (r.financeCheckedAt ?? r.sentToFinanceAt) : r.sentToFinanceAt), link,
        })
      }
    }
    for (const g of grns) {
      if (!g.tenantId) continue
      const atCeo = g.grnStatus === 'ceo_review'
      push({
        type: 'grn', typeLabel: 'Delivery (GRN)', id: g.id, tenantId: g.tenantId, title: g.grnNumber ?? 'GRN', amountCents: null,
        yourPart: g.receivedById === me ? 'raised' : 'passed_on', waitingOn: atCeo ? 'ceo' : 'finance',
        sentAt: iso(atCeo ? (g.financeCheckedAt ?? g.receivedAt) : g.receivedAt), link: '/procurement?tab=grns',
      })
    }
    for (const t of transfers) push({
      type: 'intercompany_transfer', typeLabel: 'Inter-company transfer', id: t.id, tenantId: t.tenantId,
      title: `${t.kind.charAt(0).toUpperCase()}${t.kind.slice(1).replace(/_/g, ' ')}`, amountCents: toCents(t.amountCents),
      yourPart: 'raised', waitingOn: 'ceo', sentAt: iso(t.preparedAt), link: '/accounting/intercompany',
    })
    for (const j of journals) push({
      type: 'journal_request', typeLabel: j.kind === 'amend' ? 'Journal change' : j.kind === 'reverse' ? 'Journal cancel' : 'Journal request',
      id: j.id, tenantId: j.tenantId, title: short(j.description) || 'Journal entry', amountCents: toCents(j.totalCents),
      yourPart: 'raised', waitingOn: 'ceo', sentAt: iso(j.submittedAt ?? j.preparedAt), link: '/accounting/journals',
    })
    for (const b of recons) push({
      type: 'bank_reconciliation', typeLabel: 'Bank reconciliation', id: b.id, tenantId: b.tenantId,
      title: `${day(b.periodFrom)} to ${day(b.periodTo)}`, amountCents: null,
      yourPart: 'raised', waitingOn: 'ceo', sentAt: iso(b.submittedAt), link: '/finance/bank-reconciliation',
    })
    for (const c of corrections) push({
      type: 'shift_correction', typeLabel: 'Shift correction', id: c.id, tenantId: c.tenantId, title: short(c.reason), amountCents: null,
      yourPart: 'raised', waitingOn: 'ceo', sentAt: iso(c.createdAt), link: '/finance/shift-corrections',
    })
    for (const r of reopens) push({
      type: 'period_reopen', typeLabel: 'Reopen closed books', id: r.id, tenantId: r.tenantId, title: short(r.reason), amountCents: null,
      yourPart: 'raised', waitingOn: 'ceo', sentAt: iso(r.createdAt), link: '/accounting/period-close',
    })
    for (const m of merges) push({
      type: 'account_merge', typeLabel: 'Merge ledger accounts', id: m.id, tenantId: m.tenantId, title: short(m.reason), amountCents: null,
      yourPart: 'raised', waitingOn: 'ceo', sentAt: iso(m.createdAt), link: '/configuration/chart-of-accounts',
    })
    for (const v of voids) push({
      type: 'cash_voucher_void', typeLabel: 'Void a paid cash voucher', id: v.id, tenantId: v.tenantId, title: short(v.reason), amountCents: null,
      yourPart: 'raised', waitingOn: 'ceo', sentAt: iso(v.createdAt), link: '/finance/cash-vouchers',
    })
    for (const a of assets) push({
      type: 'fixed_asset_request', typeLabel: 'Fixed asset request', id: a.id, tenantId: a.tenantId,
      title: `${a.kind.charAt(0).toUpperCase()}${a.kind.slice(1).replace(/_/g, ' ')}${a.reason ? ` — ${short(a.reason, 60)}` : ''}`,
      amountCents: a.amountCents == null ? null : toCents(a.amountCents),
      yourPart: 'raised', waitingOn: 'ceo', sentAt: iso(a.requestedAt), link: '/accounting/fixed-assets',
    })
    for (const p of pos) {
      if (!p.supplier.tenantId) continue
      push({
        type: 'purchase_order', typeLabel: 'Purchase order', id: p.id, tenantId: p.supplier.tenantId,
        title: `${p.reference ?? 'PO'} — ${p.supplier.systemKind ? 'no supplier yet' : p.supplier.name}`, amountCents: toCents(p.totalCents),
        yourPart: 'raised', waitingOn: 'ceo', sentAt: iso(p.submittedAt ?? p.createdAt), link: '/procurement?tab=pos',
      })
    }

    // Belt and braces: nothing outside the caller's own companies ever leaves.
    const allowed = new Set(members)
    const out = rows.filter((r) => allowed.has(r.tenantId))
    const names = new Map((await db.tenant.findMany({ where: { id: { in: [...new Set(out.map((r) => r.tenantId))] } }, select: { id: true, name: true } })).map((t) => [t.id, t.name]))
    for (const r of out) r.company = names.get(r.tenantId) ?? null
    return out.sort((a, b) => (a.sentAt ?? '').localeCompare(b.sentAt ?? ''))
  })
}
