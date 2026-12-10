import type { FastifyInstance } from 'fastify'
import type { Prisma } from '@prisma/client'
import { z } from 'zod'
import { prisma, serviceClient } from '../../lib/prisma.js'
import { appendRlsTenantIds } from '../../lib/rlsContext.js'
import { requireAuth, ALL_STAFF, ADMIN_ONLY } from '../auth/middleware.js'
import { AppError, ConflictError, NotFoundError } from '../../lib/errors.js'
import { TEMPLATES, getTemplate, TEMPLATE_KEYS } from './templates.js'
import { audit } from '../../lib/audit.js'
import { closedAcrossYearEnd, DEFAULT_FISCAL_YEAR_END_MONTH } from '../accounting/fiscalYear.js'
import { ensureFifoReady, readFifoCutoverAt } from '../../lib/stockLedger.js'
import { assertInt4Fits } from '../../lib/money.js'
import { invalidateTestTenants } from '../../lib/testCompany.js'
import { setFiscalReportingRequired, seedFiscalReportingOffTx } from '../connectors/routes.js'
import { fiscalReportingRequired } from '../../connectors/config.js'
import { assertTradingCompany } from '../../lib/headOffice.js'

function slugify(s: string): string {
  return s.toLowerCase().trim().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 60)
}

async function uniqueSlug(baseName: string, table: 'tenant' | 'concept'): Promise<string> {
  let slug = slugify(baseName) || (table === 'tenant' ? 'restaurant' : 'brand')
  let i = 1
  while (true) {
    const existing = table === 'tenant'
      ? await prisma.tenant.findUnique({ where: { slug } })
      : await prisma.concept.findUnique({ where: { slug } })
    if (!existing) return slug
    i++; slug = `${slugify(baseName)}-${i}`
  }
}

// ─── Combining companies: the finance wave B tables ──────────────────────────
//
// What the merge refuses before any write (422), and what it moves. Kept here
// beside the route so one file says what a merge does.

type MergeTx = Parameters<Parameters<typeof prisma.$transaction>[0]>[0]

/**
 * A merge the books cannot absorb is refused (read-only; run before the FIFO
 * cut-over and again inside the merge transaction):
 *   422 TEST_COMPANY_MERGE           one company is a test company and the other is
 *                                    not (test data never lands in real books)
 *   422 MERGE_HAS_INTERCOMPANY       either company has inter-company activity (H30):
 *                                    a Due-from / Due-to account with entries, a
 *                                    transfer, or a shared-fleet rate
 *   422 FY_END_MISMATCH              the two fiscal year ends differ and a closed
 *                                    year would be re-presented: the source has
 *                                    closed across either year end, or the target
 *                                    has closed across its own and the source has
 *                                    entries inside the target's closed range (H29)
 *   422 MERGE_CARD_SETTLEMENT_CLASH  both companies claimed the same card-payout
 *                                    day for the same unit (H12)
 *   422 MERGE_TAX_PAYMENT_CLASH      both companies recorded a tax / statutory
 *                                    payment for the same authority and month
 *                                    (one challan per company, authority, month)
 *   422 MERGE_PAYMENT_REF_CLASH      the same Raast bank reference, Raast or card-
 *                                    machine idempotency key, or bank SMS is held
 *                                    by both companies (the same transfer would
 *                                    then pay two bills)
 *   422 MERGE_HR_CLASH               one login is an HR employee in both, or both
 *                                    ran HR payroll for the same month
 *   422 MERGE_HAS_HEAD_OFFICE        either is a head office, or has a head-office
 *                                    link (live or ended), a recharge split / run
 *                                    line, or an approval hand-over (D1 §6.7) — the
 *                                    recharge history names both sides and is
 *                                    never folded into one company
 *   422 MERGE_HAS_PENDING_REQUESTS   either has a manual journal or POS connector
 *                                    change waiting for a decision (submitted) —
 *                                    decide or withdraw it first; the rest move
 *   422 ON_ACCOUNT_CLIENT_CLASH      both companies hold an on-account client
 *                                    with the same legal name — two credit
 *                                    accounts are never auto-joined
 * Shared-fleet rates are refused under MERGE_HAS_INTERCOMPANY: a rate is tied
 * to its agreement's (provider, client) pair by the composite FK
 * fleet_rates_agreement_pair_fkey (no ON UPDATE CASCADE), so with no rates the
 * agreements themselves can be repointed safely (mergeDeliveryTables).
 */
async function assertMergeable(db: typeof prisma | MergeTx, src: string, dst: string): Promise<void> {
  const pair = [src, dst]
  // Test company (lib/testCompany.ts): test data must never land in real
  // books, and a real company's books never become a test company's.
  const flags = await db.tenant.findMany({ where: { id: { in: pair } }, select: { id: true, isTest: true } })
  const testOf = (id: string) => flags.find((t) => t.id === id)?.isTest === true
  if (testOf(src) !== testOf(dst)) {
    throw new AppError(
      'TEST_COMPANY_MERGE',
      'One of these is a test company and the other is not. A test company\'s data must never land in a real company\'s books (or the reverse) — they cannot be combined.',
      422,
      { sourceIsTest: testOf(src), targetIsTest: testOf(dst) },
    )
  }
  // Kitchen flow (2026-10-26): a prep (sub-recipe) is ONE stock item per company — both companies holding one for the
  // same recipe would leave two after the merge (inventory_items_tenantId_prepRecipeId_key). A person merges those
  // stock items first (count one to zero), then the companies.
  const prepClash = await db.$queryRaw<Array<{ n: bigint }>>`
    SELECT COUNT(*)::bigint AS n FROM inventory_items a JOIN inventory_items b ON a."prepRecipeId" = b."prepRecipeId"
     WHERE a."tenantId" = ${src} AND b."tenantId" = ${dst} AND a."prepRecipeId" IS NOT NULL`
  if (Number(prepClash[0]?.n ?? 0) > 0) {
    throw new AppError('PREP_ITEM_CLASH', 'Both companies keep stock of the same prep — move one company\'s prep stock out first', 422, { count: Number(prepClash[0]!.n) })
  }
  // Promo codes (gap closed with the marketing board, 2026-11-03): a LIVE code is unique per company
  // (promo_codes_tenant_code_live_key) and customers type it — never renamed by a merge. Both companies holding the
  // same live code: retire one first, then merge.
  const promoClash = await db.$queryRaw<Array<{ n: bigint }>>`
    SELECT COUNT(*)::bigint AS n FROM promo_codes a JOIN promo_codes b ON a."code" = b."code"
     WHERE a."tenantId" = ${src} AND b."tenantId" = ${dst} AND a."deletedAt" IS NULL AND b."deletedAt" IS NULL`
  if (Number(promoClash[0]?.n ?? 0) > 0) {
    throw new AppError('PROMO_CODE_CLASH', 'Both companies have a live promo code with the same text — delete or rename one, then combine them', 422, { count: Number(promoClash[0]!.n) })
  }
  // Head office (D1 §6.7): never merged, and a company it serves is not either.
  const [hoTenants, hoLinks, splitLines, runLines, delegations] = await Promise.all([
    db.tenant.count({ where: { id: { in: pair }, kind: 'head_office' } }),
    db.headOfficeLink.count({ where: { OR: [{ tenantId: { in: pair } }, { companyTenantId: { in: pair } }] } }),
    db.rechargeSplitLine.count({ where: { OR: [{ tenantId: { in: pair } }, { companyTenantId: { in: pair } }] } }),
    db.rechargeRunLine.count({ where: { OR: [{ tenantId: { in: pair } }, { companyTenantId: { in: pair } }] } }),
    db.approvalDelegation.count({ where: { OR: [{ tenantId: { in: pair } }, { companyTenantId: { in: pair } }] } }),
  ])
  if (hoTenants + hoLinks + splitLines + runLines + delegations > 0) {
    throw new AppError(
      'MERGE_HAS_HEAD_OFFICE',
      hoTenants > 0
        ? 'A head office cannot be combined with another company.'
        : 'One of these companies is (or was) served by a head office — its links, recharges or approval hand-overs name both sides and cannot be folded into one company.',
      422,
      { headOffices: hoTenants, links: hoLinks, rechargeSplitLines: splitLines, rechargeRunLines: runLines, approvalDelegations: delegations },
    )
  }
  // Requests waiting for a decision are bound to their company's approvers.
  const [pendingJournals, pendingConnectorChanges] = await Promise.all([
    db.journalRequest.count({ where: { tenantId: { in: pair }, status: 'submitted' } }),
    db.posConnectorChange.count({ where: { tenantId: { in: pair }, status: 'submitted' } }),
  ])
  if (pendingJournals + pendingConnectorChanges > 0) {
    throw new AppError(
      'MERGE_HAS_PENDING_REQUESTS',
      'One of these companies has a manual journal or a POS connector change waiting for approval — approve, return or withdraw it before merging.',
      422,
      { journalRequests: pendingJournals, posConnectorChanges: pendingConnectorChanges },
    )
  }
  const [icAccounts, transfers, fleetRates] = await Promise.all([
    db.account.count({
      where: {
        controlledBy: 'intercompany',
        OR: [{ tenantId: { in: pair } }, { counterpartyTenantId: { in: pair } }],
        journalLines: { some: {} },
      },
    }),
    db.intercompanyTransfer.count({ where: { OR: [{ tenantId: { in: pair } }, { counterpartyTenantId: { in: pair } }] } }),
    db.fleetRate.count({ where: { OR: [{ tenantId: { in: pair } }, { clientTenantId: { in: pair } }] } }),
  ])
  if (icAccounts + transfers + fleetRates > 0) {
    throw new AppError(
      'MERGE_HAS_INTERCOMPANY',
      'One of these companies has inter-company activity (Due-from / Due-to entries, transfers or shared-fleet rates). Merging would fold both sides of those balances into one company — settle them first, then ask finance how to close them.',
      422,
      { icAccountsWithEntries: icAccounts, transfers, fleetRates },
    )
  }
  const tenants = await db.tenant.findMany({ where: { id: { in: pair } }, select: { id: true, fiscalYearEndMonth: true } })
  const monthOf = (id: string) => tenants.find((t) => t.id === id)?.fiscalYearEndMonth ?? DEFAULT_FISCAL_YEAR_END_MONTH
  if (monthOf(src) !== monthOf(dst)) {
    // The source's closed years would be re-presented on the target's year end
    // (its entries move): refused when the source has closed across EITHER year
    // end. The target's closed years would gain the source's entries: refused
    // when the target has closed across its own year end and the source has an
    // entry inside that closed range. (PATCH /tenants/:id needs a reason, an
    // audit row and a flag for the same change — a merge never does it silently.)
    let reason: 'source' | 'target' | null = null
    if (await closedAcrossYearEnd(db, src, [monthOf(src), monthOf(dst)])) reason = 'source'
    else if (await closedAcrossYearEnd(db, dst, [monthOf(dst)])) {
      const dstLock = await db.periodLock.findFirst({ where: { tenantId: dst }, orderBy: { lockedThrough: 'desc' }, select: { lockedThrough: true } })
      if (dstLock && await db.journalEntry.count({ where: { tenantId: src, entryDate: { lte: dstLock.lockedThrough } } }) > 0) reason = 'target'
    }
    if (reason) {
      throw new AppError(
        'FY_END_MISMATCH',
        reason === 'source'
          ? `The two companies end their fiscal years in different months (${monthOf(src)} and ${monthOf(dst)}) and the company being merged has closed its books across a year end — merging would re-present its closed years on the other year end. Align the year ends first.`
          : `The two companies end their fiscal years in different months (${monthOf(src)} and ${monthOf(dst)}), the company being kept has closed its books across a year end, and the company being merged has entries inside that closed range — merging would change closed years. Align the year ends first.`,
        422,
        { sourceMonth: monthOf(src), targetMonth: monthOf(dst), closedYearsOf: reason },
      )
    }
  }
  const [clash] = await db.$queryRaw<Array<{ n: number }>>`
    SELECT count(*)::int AS n
      FROM card_settlement_days a
      JOIN card_settlement_days b ON b.unit = a.unit AND b.day = a.day
     WHERE a."tenantId" = ${src} AND b."tenantId" = ${dst}`
  if ((clash?.n ?? 0) > 0) {
    throw new AppError(
      'MERGE_CARD_SETTLEMENT_CLASH',
      `Both companies have card payouts claiming the same day(s) (${clash!.n}) — undo one side on Reconciliation → Card payouts before merging.`,
      422,
      { days: clash!.n },
    )
  }
  // A month may hold several challans (top-ups, finance audit 2026-10-17
  // item 22) but one CPR number once per (company, authority, month): two
  // records of the same challan are never collapsed into one.
  const taxClash = await db.$queryRaw<Array<{ authority: string; periodFrom: Date }>>`
    SELECT a.authority, a."periodFrom"
      FROM sales_tax_payments a
      JOIN sales_tax_payments b ON b.authority = a.authority AND b."periodFrom" = a."periodFrom" AND b."cprNumber" = a."cprNumber"
     WHERE a."tenantId" = ${src} AND b."tenantId" = ${dst}
     ORDER BY a."periodFrom", a.authority`
  if (taxClash.length > 0) {
    // periodFrom is the Karachi month's first instant (UTC+5).
    const month = (d: Date) => new Date(d.getTime() + 5 * 3_600_000).toISOString().slice(0, 7)
    const list = taxClash.map((c) => `${c.authority.toUpperCase()} ${month(c.periodFrom)}`)
    throw new AppError(
      'MERGE_TAX_PAYMENT_CLASH',
      `Both companies have recorded the same challan (CPR number) for the same authority and month (${list.join(', ')}) — a CPR is recorded once. Remove the wrong record on Accounting → Sales tax return before merging.`,
      422,
      { clashes: taxClash.map((c) => ({ authority: c.authority, month: month(c.periodFrom) })) },
    )
  }
  // Payment references are unique per company: the same bank transfer must
  // never be able to pay a bill in each of the two halves.
  const refClash = await db.$queryRaw<Array<{ kind: string; ref: string }>>`
    SELECT 'raast_reference' AS kind, a."bankRef" AS ref FROM raast_receipts a
      JOIN raast_receipts b ON b."bankRef" = a."bankRef"
     WHERE a."tenantId" = ${src} AND b."tenantId" = ${dst} AND a."bankRef" IS NOT NULL
    UNION ALL
    SELECT 'raast_key', a."idempotencyKey" FROM raast_receipts a
      JOIN raast_receipts b ON b."idempotencyKey" = a."idempotencyKey"
     WHERE a."tenantId" = ${src} AND b."tenantId" = ${dst}
    UNION ALL
    SELECT 'card_machine_key', a."idempotencyKey" FROM terminal_charges a
      JOIN terminal_charges b ON b."idempotencyKey" = a."idempotencyKey"
     WHERE a."tenantId" = ${src} AND b."tenantId" = ${dst}
    UNION ALL
    SELECT 'bank_sms', a."bodyHash" FROM bank_sms_alerts a
      JOIN bank_sms_alerts b ON b."bodyHash" = a."bodyHash"
     WHERE a."tenantId" = ${src} AND b."tenantId" = ${dst}
    UNION ALL
    SELECT 'bank_sms_reference', a."claimedRef" FROM bank_sms_alerts a
      JOIN bank_sms_alerts b ON b."claimedRef" = a."claimedRef"
     WHERE a."tenantId" = ${src} AND b."tenantId" = ${dst} AND a."claimedRef" IS NOT NULL
    LIMIT 20`
  if (refClash.length > 0) {
    const refs = refClash.filter((c) => c.kind === 'raast_reference' || c.kind === 'bank_sms_reference').map((c) => c.ref)
    throw new AppError(
      'MERGE_PAYMENT_REF_CLASH',
      `Both companies hold the same payment record${refs.length ? ` (bank reference ${[...new Set(refs)].join(', ')})` : ''} — one bank transfer cannot have paid a bill in each. Ask finance to resolve it on Reconciliation → Raast before merging.`,
      422,
      { clashes: refClash.map((c) => ({ kind: c.kind, ...(c.kind.endsWith('reference') ? { ref: c.ref } : {}) })) },
    )
  }
  // HR: one employee record per login per company, one payroll run per month.
  const hrClash = await db.$queryRaw<Array<{ kind: string; key: string }>>`
    SELECT 'login' AS kind, a."userId" AS key FROM hr_employees a
      JOIN hr_employees b ON b."userId" = a."userId"
     WHERE a."tenantId" = ${src} AND b."tenantId" = ${dst} AND a."userId" IS NOT NULL
    UNION ALL
    SELECT 'payroll_month', a.period FROM hr_payroll_runs a
      JOIN hr_payroll_runs b ON b.period = a.period
     WHERE a."tenantId" = ${src} AND b."tenantId" = ${dst}
    UNION ALL
    SELECT 'stipend_month', a.period FROM intern_payroll_runs a
      JOIN intern_payroll_runs b ON b.period = a.period
     WHERE a."tenantId" = ${src} AND b."tenantId" = ${dst}
    ORDER BY 1, 2
    LIMIT 50`
  if (hrClash.length > 0) {
    const months = hrClash.filter((c) => c.kind === 'payroll_month').map((c) => c.key)
    const stipendMonths = hrClash.filter((c) => c.kind === 'stipend_month').map((c) => c.key)
    const logins = hrClash.filter((c) => c.kind === 'login').length
    throw new AppError(
      'MERGE_HR_CLASH',
      [
        logins > 0 ? `${logins} login(s) are an HR employee in both companies` : null,
        months.length > 0 ? `both companies ran HR payroll for ${months.join(', ')}` : null,
        stipendMonths.length > 0 ? `both companies ran intern stipend payroll for ${stipendMonths.join(', ')}` : null,
      ].filter(Boolean).join('; ') + ' — two people\'s (or two months\') payroll history is never collapsed into one. Resolve it in HR before merging.',
      422,
      { employeesInBoth: logins, payrollMonthsInBoth: months, stipendMonthsInBoth: stipendMonths },
    )
  }
  // On-account clients: one legal client is one credit account per company.
  const srcClients = await db.customerAccount.findMany({ where: { tenantId: src }, select: { legalName: true } })
  if (srcClients.length > 0) {
    const clashes = await db.customerAccount.findMany({
      where: { tenantId: dst, legalName: { in: srcClients.map((c) => c.legalName) } },
      select: { legalName: true },
      orderBy: { legalName: 'asc' },
    })
    if (clashes.length > 0) {
      const names = clashes.map((c) => c.legalName)
      throw new AppError(
        'ON_ACCOUNT_CLIENT_CLASH',
        `Both companies have an on-account client named ${names.join(', ')} — two credit accounts for one client are never joined automatically. Ask finance to close or rename one before merging.`,
        422,
        { legalNames: names },
      )
    }
  }
}

/** `base` made unique against `taken`: base, then base-2, base-3 … (added to `taken`). */
function freeName(base: string, taken: Set<string>): string {
  let name = base
  for (let i = 2; taken.has(name); i++) name = `${base}-${i}`
  taken.add(name)
  return name
}

/**
 * Move every finance wave B company table (and the finance-wave-A parents they
 * hang off) from `src` to `dst`, inside the merge transaction. Company-keyed
 * unique keys stay unique: a fixed-asset class the target already has (by
 * key) absorbs the source's (assets and pools name their class by key); a
 * colliding asset tag or receivable-invoice number gets '-<source slug>'; the
 * source's cash requests are renumbered after the target's (seq is per
 * company; the printed number keeps its old digits plus '-<source slug>').
 * On-account clients (customer_accounts) move with their cards and charges: a
 * client number the target already uses is renumbered after the target's
 * highest OA number (OA-NNNN); a legal-name clash was refused in
 * assertMergeable (ON_ACCOUNT_CLIENT_CLASH); a card whose token hash the
 * target already holds (practically impossible) is revoked and its hash
 * retired so it can never be scanned again. Strikes, bans, rider job events
 * and fleet agreements move in mergeDeliveryTables.
 */
async function mergeFinanceTables(tx: MergeTx, src: string, dst: string, srcSlug: string) {
  // Fixed assets — classes by key.
  const srcClasses = await tx.fixedAssetClass.findMany({ where: { tenantId: src }, select: { id: true, key: true } })
  if (srcClasses.length > 0) {
    const dstKeys = new Set((await tx.fixedAssetClass.findMany({ where: { tenantId: dst }, select: { key: true } })).map((c) => c.key))
    for (const c of srcClasses) {
      if (dstKeys.has(c.key)) {
        // A payee voucher naming the source's class (equipment, 2026-10-19) takes the target's twin of the same key.
        const twin = await tx.fixedAssetClass.findFirst({ where: { tenantId: dst, key: c.key }, select: { id: true } })
        if (twin) await tx.cashVoucher.updateMany({ where: { assetClassId: c.id }, data: { assetClassId: twin.id } })
        await tx.fixedAssetClass.delete({ where: { id: c.id } })
      }
      else await tx.fixedAssetClass.update({ where: { id: c.id }, data: { tenantId: dst } })
    }
  }
  // Asset tags are unique per company.
  let assetTagsRenamed = 0
  const srcTagged = await tx.fixedAsset.findMany({ where: { tenantId: src, assetTag: { not: null } }, select: { id: true, assetTag: true } })
  if (srcTagged.length > 0) {
    const taken = new Set((await tx.fixedAsset.findMany({ where: { tenantId: dst, assetTag: { not: null } }, select: { assetTag: true } }))
      .map((a) => a.assetTag!))
    for (const a of srcTagged) {
      if (!taken.has(a.assetTag!)) { taken.add(a.assetTag!); continue }
      await tx.fixedAsset.update({ where: { id: a.id }, data: { assetTag: freeName(`${a.assetTag}-${srcSlug}`, taken) } })
      assetTagsRenamed++
    }
  }
  // Receivable invoice numbers are unique per company.
  let invoiceNumbersRenamed = 0
  const srcInvoices = await tx.receivableInvoice.findMany({ where: { tenantId: src }, select: { id: true, number: true } })
  if (srcInvoices.length > 0) {
    const taken = new Set((await tx.receivableInvoice.findMany({ where: { tenantId: dst }, select: { number: true } })).map((i) => i.number))
    for (const inv of srcInvoices) {
      if (!taken.has(inv.number)) { taken.add(inv.number); continue }
      await tx.receivableInvoice.update({ where: { id: inv.id }, data: { number: freeName(`${inv.number}-${srcSlug}`, taken) } })
      invoiceNumbersRenamed++
    }
  }
  // Cash requests: seq is per company — the source's continue after the target's.
  let cashRequestsRenumbered = 0
  const dstMaxSeq = (await tx.cashVoucher.aggregate({ where: { tenantId: dst }, _max: { seq: true } }))._max.seq ?? 0
  if (dstMaxSeq > 0) {
    const srcVouchers = await tx.cashVoucher.findMany({ where: { tenantId: src }, select: { id: true, number: true }, orderBy: { seq: 'asc' } })
    let next = dstMaxSeq
    for (const v of srcVouchers) {
      await tx.cashVoucher.update({ where: { id: v.id }, data: { tenantId: dst, seq: ++next, number: `${v.number}-${srcSlug}` } })
      cashRequestsRenumbered++
    }
  }

  // On-account clients: numbers are unique per company.
  let onAccountClientsRenumbered = 0
  const srcClients = await tx.customerAccount.findMany({ where: { tenantId: src }, select: { id: true, number: true }, orderBy: { number: 'asc' } })
  if (srcClients.length > 0) {
    const dstNumbers = (await tx.customerAccount.findMany({ where: { tenantId: dst }, select: { number: true } })).map((c) => c.number)
    const taken = new Set(dstNumbers)
    let next = Math.max(0, ...dstNumbers.map((n) => { const m = /^OA-(\d+)$/.exec(n); return m ? Number(m[1]) : 0 }))
    for (const c of srcClients) {
      if (!taken.has(c.number)) continue
      let number: string
      do number = `OA-${String(++next).padStart(4, '0')}`
      while (taken.has(number) || srcClients.some((o) => o.number === number))
      taken.add(number)
      await tx.customerAccount.update({ where: { id: c.id }, data: { number } })
      onAccountClientsRenumbered++
    }
  }
  // On-account cards: token hashes are unique per company.
  let onAccountCardsRevoked = 0
  const srcCards = await tx.customerAccountCard.findMany({ where: { tenantId: src }, select: { id: true, tokenHash: true, revokedAt: true } })
  if (srcCards.length > 0) {
    const dstHashes = new Set((await tx.customerAccountCard.findMany({
      where: { tenantId: dst, tokenHash: { in: srcCards.map((c) => c.tokenHash) } },
      select: { tokenHash: true },
    })).map((c) => c.tokenHash))
    for (const c of srcCards) {
      if (!dstHashes.has(c.tokenHash)) continue
      // Not a sha256 hex, so no scanned code can ever match it again.
      await tx.customerAccountCard.update({
        where: { id: c.id },
        data: {
          tokenHash: `merged:${c.id}`,
          ...(c.revokedAt ? {} : { revokedAt: new Date(), revokedReason: 'merged: the same code exists in the target company' }),
        },
      })
      if (!c.revokedAt) onAccountCardsRevoked++
    }
  }
  const moved = async (model: { updateMany(args: { where: { tenantId: string }; data: { tenantId: string } }): Promise<{ count: number }> }) =>
    (await model.updateMany({ where: { tenantId: src }, data: { tenantId: dst } })).count
  const onAccountClientsMoved = await moved(tx.customerAccount)
  const onAccountCardsMoved = await moved(tx.customerAccountCard)
  const onAccountChargesMoved = await moved(tx.customerAccountCharge)
  // City Ledger settlements (2026-10-24): CLS numbers are per company — a clash takes the source's slug; their
  // idempotency keys only guarded the original request, so they are cleared. The allocations follow.
  const srcSettlements = await tx.cityLedgerSettlement.findMany({ where: { tenantId: src }, select: { id: true, number: true } })
  if (srcSettlements.length > 0) {
    const dstTaken = new Set((await tx.cityLedgerSettlement.findMany({ where: { tenantId: dst, number: { in: srcSettlements.map((x) => x.number) } }, select: { number: true } })).map((x) => x.number))
    for (const x of srcSettlements) {
      await tx.cityLedgerSettlement.update({ where: { id: x.id }, data: { idempotencyKey: null, ...(dstTaken.has(x.number) ? { number: `${x.number}-${srcSlug}` } : {}) } })
    }
  }
  await moved(tx.cityLedgerSettlement)
  await moved(tx.cityLedgerAllocation)

  const repoint: Array<{
    updateMany(args: { where: { tenantId: string }; data: { tenantId: string } }): Promise<unknown>
  }> = [
    // Fixed assets (v2) and prepayment releases.
    tx.fixedAsset, tx.fixedAssetEvent, tx.fixedAssetPool, tx.fixedAssetTaxYear, tx.fixedAssetRun, tx.fixedAssetDepreciation,
    tx.prepaidRelease,
    // Food cost on FIFO lots: the lots and their movements, GRNI matches, and
    // the stock documents' own company columns.
    tx.stockLot, tx.stockMovement, tx.grniMatch, tx.goodsReceipt, tx.wasteLog, tx.physicalCount, tx.prepBatch,
    // Stock by site (2026-10-24): the per-site on-hand cache follows its items (unique per item + site, no company).
    tx.stockBalance,
    // Card payouts (H12).
    tx.cardSettlement, tx.cardSettlementDay,
    // Receivables (the invoices the bad-debt write-offs belong to) and G12 write-offs + evidence.
    tx.receivableInvoice, tx.receivablePayment, tx.receivableWriteOff, tx.receivableWriteOffAttachment,
    // Petty cash and cash requests (the boxes and requests the settlements, spend lines and movements belong to).
    tx.pettyCashBox, tx.cashVoucher, tx.cashVoucherAttachment, tx.cashVoucherSettlement, tx.pettyCashSpendLine, tx.pettyCashMovement,
    // The Trash bin (2026-10-15): entries and copy log follow their company.
    tx.trashEntry, tx.trashCopy,
    // The bell (2026-10-16): a plain repoint — the (userId, dedupeKey) unique key carries no company.
    tx.staffNotification,
  ]
  for (const model of repoint) {
    await model.updateMany({ where: { tenantId: src }, data: { tenantId: dst } })
  }
  return {
    assetTagsRenamed, invoiceNumbersRenamed, cashRequestsRenumbered,
    onAccountClientsMoved, onAccountClientsRenumbered, onAccountCardsMoved, onAccountCardsRevoked, onAccountChargesMoved,
  }
}

/**
 * Delivery and customers (inside the merge transaction). Strikes and bans are
 * servd-wide in effect (owner, 2026-10-15: a ban blocks the customer at every
 * brand of every company), but each row still names the company that raised
 * it, so it moves with that company:
 *   - customer_strikes: straight repoint;
 *   - customer_bans: when both companies hold an ACTIVE AUTO ban (bannedById
 *     null, not lifted) for the same customer, the source's is lifted ('merged
 *     into <target>') first — the target's stays, so the customer stays
 *     blocked; then repoint. (Since bans are servd-wide — one active auto ban
 *     per customer, index customer_bans_one_active_auto_per_customer — twins
 *     can no longer arise; the lift stays as a guard for old data);
 *   - rider_job_events: tenantId (the order's company) and riderTenantId (the
 *     rider's company) both repoint;
 *   - fleet_agreements: one between the two companies ends (isActive false; a
 *     company never carries its own orders under an agreement) and stays on the
 *     soft-deleted source as history; any other is repointed to the target,
 *     unless the target already has that pair — then the target's is kept and
 *     the source's ends. Rates were refused in assertMergeable, so no
 *     fleet_rates_agreement_pair_fkey row can be orphaned.
 */
async function mergeDeliveryTables(tx: MergeTx, src: string, dst: string, ctx: { actorId: string; targetName: string }) {
  const now = new Date()
  // Bans: twin active auto bans.
  let bansLifted = 0
  const srcAuto = await tx.customerBan.findMany({
    where: { tenantId: src, liftedAt: null, bannedById: null, customerId: { not: null } },
    select: { id: true, customerId: true },
  })
  if (srcAuto.length > 0) {
    const dstAuto = new Set((await tx.customerBan.findMany({
      where: { tenantId: dst, liftedAt: null, bannedById: null, customerId: { in: srcAuto.map((b) => b.customerId!) } },
      select: { customerId: true },
    })).map((b) => b.customerId))
    const twins = srcAuto.filter((b) => dstAuto.has(b.customerId)).map((b) => b.id)
    if (twins.length > 0) {
      bansLifted = (await tx.customerBan.updateMany({
        where: { id: { in: twins }, liftedAt: null },
        data: { liftedAt: now, liftedById: ctx.actorId, liftReason: `merged into ${ctx.targetName}` },
      })).count
    }
  }
  const strikesMoved = (await tx.customerStrike.updateMany({ where: { tenantId: src }, data: { tenantId: dst } })).count
  const bansMoved = (await tx.customerBan.updateMany({ where: { tenantId: src }, data: { tenantId: dst } })).count
  // Rider job events: both company columns.
  const jobEventsMoved = (await tx.riderJobEvent.updateMany({ where: { tenantId: src }, data: { tenantId: dst } })).count
  const jobEventRiderSidesMoved = (await tx.riderJobEvent.updateMany({ where: { riderTenantId: src }, data: { riderTenantId: dst } })).count
  // Fleet agreements.
  const fleetAgreementsEnded = (await tx.fleetAgreement.updateMany({
    where: { OR: [{ providerTenantId: src, clientTenantId: dst }, { providerTenantId: dst, clientTenantId: src }], isActive: true },
    data: { isActive: false },
  })).count
  let fleetAgreementsMoved = 0
  let fleetAgreementsSuperseded = 0
  const srcAgreements = await tx.fleetAgreement.findMany({
    where: {
      OR: [
        { providerTenantId: src, clientTenantId: { notIn: [src, dst] } },
        { clientTenantId: src, providerTenantId: { notIn: [src, dst] } },
      ],
    },
    select: { id: true, providerTenantId: true, clientTenantId: true, isActive: true },
  })
  for (const a of srcAgreements) {
    const providerTenantId = a.providerTenantId === src ? dst : a.providerTenantId
    const clientTenantId = a.clientTenantId === src ? dst : a.clientTenantId
    const twin = await tx.fleetAgreement.findUnique({
      where: { providerTenantId_clientTenantId: { providerTenantId, clientTenantId } },
      select: { id: true },
    })
    if (twin) {
      if (a.isActive) { await tx.fleetAgreement.update({ where: { id: a.id }, data: { isActive: false } }); fleetAgreementsSuperseded++ }
      continue
    }
    await tx.fleetAgreement.update({ where: { id: a.id }, data: { providerTenantId, clientTenantId } })
    fleetAgreementsMoved++
  }
  return {
    strikesMoved, bansMoved, bansLifted, jobEventsMoved, jobEventRiderSidesMoved,
    fleetAgreementsMoved, fleetAgreementsEnded, fleetAgreementsSuperseded,
  }
}

/**
 * Head-office module pending state (D3): manual journal requests and POS
 * connector changes follow their company (submitted ones were refused in
 * assertMergeable). A draft or returned journal names the source's accounts by
 * id in its lines; those whose code the target already had were folded into
 * the target's account, so the lines are remapped to it.
 */
async function mergeRequestTables(tx: MergeTx, src: string, dst: string, accountRemap: Map<string, string>) {
  if (accountRemap.size > 0) {
    const open = await tx.journalRequest.findMany({
      where: { tenantId: src, status: { in: ['draft', 'returned'] } },
      select: { id: true, lines: true },
    })
    for (const r of open) {
      if (!Array.isArray(r.lines)) continue
      let changed = false
      const lines = (r.lines as unknown[]).map((l) => {
        if (l && typeof l === 'object' && typeof (l as { accountId?: unknown }).accountId === 'string') {
          const to = accountRemap.get((l as { accountId: string }).accountId)
          if (to) { changed = true; return { ...(l as Record<string, unknown>), accountId: to } }
        }
        return l
      })
      if (changed) await tx.journalRequest.update({ where: { id: r.id }, data: { lines: lines as Prisma.InputJsonValue } })
    }
  }
  const journalRequestsMoved = (await tx.journalRequest.updateMany({ where: { tenantId: src }, data: { tenantId: dst } })).count
  const posConnectorChangesMoved = (await tx.posConnectorChange.updateMany({ where: { tenantId: src }, data: { tenantId: dst } })).count
  return { journalRequestsMoved, posConnectorChangesMoved }
}

/**
 * System suppliers (Supplier.systemKind, one per company — 'cash_purchases' is
 * created on first use by procurement/receiving.ts): when both companies have
 * one, the target's absorbs the source's — every document naming the source's
 * row is repointed to the target's, then the source's row is dropped. Runs
 * BEFORE the generic supplier repoint, which would otherwise hit
 * @@unique([tenantId, systemKind]) and roll the whole merge back.
 */
async function mergeSystemSuppliers(tx: MergeTx, src: string, dst: string, srcSlug: string): Promise<number> {
  // servd suppliers (lib/supplierMaster.ts): one LIVE account per servd supplier per company. Where both companies
  // have an account with the same supplier, the source's account comes over UNLINKED (both balances stay, each on its
  // own row) — the CEO deletes the unused one or re-links it from the supplier editor.
  await tx.$executeRaw`
    UPDATE suppliers s SET "masterSupplierId" = NULL
     WHERE s."tenantId" = ${src} AND s."deletedAt" IS NULL AND s."masterSupplierId" IS NOT NULL
       AND EXISTS (SELECT 1 FROM suppliers d WHERE d."tenantId" = ${dst} AND d."deletedAt" IS NULL AND d."masterSupplierId" = s."masterSupplierId")`
  const srcSys = await tx.supplier.findMany({ where: { tenantId: src, systemKind: { not: null } }, select: { id: true, systemKind: true } })
  let absorbed = 0
  for (const s of srcSys) {
    const twin = await tx.supplier.findFirst({ where: { tenantId: dst, systemKind: s.systemKind }, select: { id: true } })
    if (!twin) continue
    // Bill numbers are unique per supplier: a clash keeps its digits + '-<source slug>'.
    const srcBills = await tx.supplierBill.findMany({ where: { supplierId: s.id }, select: { id: true, billNumber: true } })
    if (srcBills.length > 0) {
      const taken = new Set((await tx.supplierBill.findMany({ where: { supplierId: twin.id }, select: { billNumber: true } })).map((b) => b.billNumber))
      for (const b of srcBills) {
        if (!taken.has(b.billNumber)) { taken.add(b.billNumber); continue }
        await tx.supplierBill.update({ where: { id: b.id }, data: { billNumber: freeName(`${b.billNumber}-${srcSlug}`, taken) } })
      }
    }
    // A fresh argument object per call: the client stamps `updatedAt` into the data of a model that has one, and a
    // shared object then carried it to supplier_payments (no such column) — the whole merge rolled back.
    const move = () => ({ where: { supplierId: s.id }, data: { supplierId: twin.id } })
    await tx.goodsReceipt.updateMany(move())
    await tx.purchaseOrder.updateMany(move())
    await tx.supplierBill.updateMany(move())
    await tx.supplierPayment.updateMany(move())
    await tx.inventoryItem.updateMany(move())
    await tx.itemPriceHistory.updateMany(move())
    await tx.capexLine.updateMany(move())
    await tx.opexLine.updateMany(move())
    await tx.fixedAsset.updateMany(move())
    await tx.supplierConversation.updateMany(move())
    await tx.supplierPortalToken.updateMany(move())
    await tx.supplier.delete({ where: { id: s.id } })
    absorbed++
  }
  return absorbed
}

/**
 * The company money, tax and HR tables that are not finance wave B (moved in
 * the merge transaction, after assertMergeable has refused the clashes it
 * cannot resolve — MERGE_TAX_PAYMENT_CLASH, MERGE_PAYMENT_REF_CLASH,
 * MERGE_HR_CLASH):
 *   - straight repoint: exception flags (open posting / stock failures follow
 *     their documents, so the target's backfill re-posts them), sales-tax and
 *     statutory payments, Raast receipts, card-machine charges, bank SMS
 *     devices and alerts, deposit drops, gift cards (code is globally unique),
 *     wallet transactions, tip pools, bank statement imports, supplier credit
 *     applications;
 *   - loyalty accounts and wallets (one per company and customer): a customer
 *     with one in each keeps the target's, with the source's points, lifetime
 *     points, stamps and balance added to it (loyalty transactions follow);
 *   - tax invoices: a colliding number gets '-<source slug>'; a numbering
 *     series both companies have keeps the higher counter;
 *   - HR: employees (a colliding employee code gets '-<source slug>'), payroll
 *     runs and payslips, records, documents, org units (a same-named unit of
 *     the same kind gets ' (<source slug>)' — ids are kept, records name units
 *     by id), form versions (a section both have is renumbered after the
 *     target's, the records with it, and stays inactive when the target has an
 *     active form) and letter templates (the target's wins on a key).
 */
async function mergeMoneyAndHrTables(tx: MergeTx, src: string, dst: string, srcSlug: string) {
  // Loyalty accounts: one per (company, customer).
  let loyaltyAccountsCombined = 0
  const srcLoyalty = await tx.loyaltyAccount.findMany({ where: { tenantId: src } })
  if (srcLoyalty.length > 0) {
    const dstBy = new Map((await tx.loyaltyAccount.findMany({
      where: { tenantId: dst, customerId: { in: srcLoyalty.map((a) => a.customerId) } },
    })).map((a) => [a.customerId, a]))
    for (const a of srcLoyalty) {
      const twin = dstBy.get(a.customerId)
      if (!twin) { await tx.loyaltyAccount.update({ where: { id: a.id }, data: { tenantId: dst } }); continue }
      const stamps: Record<string, number> = { ...((twin.stampCounts ?? {}) as Record<string, number>) }
      for (const [k, v] of Object.entries((a.stampCounts ?? {}) as Record<string, number>)) stamps[k] = (Number(stamps[k]) || 0) + (Number(v) || 0)
      await tx.loyaltyAccount.update({
        where: { id: twin.id },
        data: { pointsBalance: { increment: a.pointsBalance }, lifetimePoints: { increment: a.lifetimePoints }, stampCounts: stamps },
      })
      await tx.loyaltyTransaction.updateMany({ where: { loyaltyAccountId: a.id }, data: { loyaltyAccountId: twin.id } })
      await tx.loyaltyAccount.delete({ where: { id: a.id } })
      loyaltyAccountsCombined++
    }
  }
  // Wallets: one per (company, customer).
  let walletsCombined = 0
  const srcWallets = await tx.customerWallet.findMany({ where: { tenantId: src } })
  if (srcWallets.length > 0) {
    const dstBy = new Map((await tx.customerWallet.findMany({
      where: { tenantId: dst, customerId: { in: srcWallets.map((w) => w.customerId) } },
    })).map((w) => [w.customerId, w]))
    for (const w of srcWallets) {
      const twin = dstBy.get(w.customerId)
      if (!twin) { await tx.customerWallet.update({ where: { id: w.id }, data: { tenantId: dst } }); continue }
      assertInt4Fits(twin.balanceCents + w.balanceCents, 'combined wallet balance')
      await tx.customerWallet.update({ where: { id: twin.id }, data: { balanceCents: { increment: w.balanceCents } } })
      await tx.customerWallet.delete({ where: { id: w.id } })
      walletsCombined++
    }
  }
  // Tax invoices: numbers are unique per company.
  let taxInvoiceNumbersRenamed = 0
  const srcTaxInvoices = await tx.taxInvoice.findMany({ where: { tenantId: src }, select: { id: true, invoiceNumber: true } })
  if (srcTaxInvoices.length > 0) {
    const taken = new Set((await tx.taxInvoice.findMany({ where: { tenantId: dst }, select: { invoiceNumber: true } })).map((i) => i.invoiceNumber))
    for (const inv of srcTaxInvoices) {
      if (!taken.has(inv.invoiceNumber)) { taken.add(inv.invoiceNumber); continue }
      await tx.taxInvoice.update({ where: { id: inv.id }, data: { invoiceNumber: freeName(`${inv.invoiceNumber}-${srcSlug}`, taken) } })
      taxInvoiceNumbersRenamed++
    }
  }
  const srcSeries = await tx.taxInvoiceSeries.findMany({ where: { tenantId: src } })
  for (const s of srcSeries) {
    const twin = await tx.taxInvoiceSeries.findUnique({ where: { tenantId_head: { tenantId: dst, head: s.head } } })
    if (twin) {
      if (s.lastValue > twin.lastValue) {
        await tx.taxInvoiceSeries.update({ where: { tenantId_head: { tenantId: dst, head: s.head } }, data: { lastValue: s.lastValue } })
      }
      await tx.taxInvoiceSeries.delete({ where: { tenantId_head: { tenantId: src, head: s.head } } })
    } else {
      await tx.taxInvoiceSeries.update({ where: { tenantId_head: { tenantId: src, head: s.head } }, data: { tenantId: dst } })
    }
  }

  // HR — employee codes are unique per company.
  let employeeCodesRenamed = 0
  const srcEmployees = await tx.hrEmployee.findMany({ where: { tenantId: src }, select: { id: true, employeeCode: true } })
  if (srcEmployees.length > 0) {
    const taken = new Set((await tx.hrEmployee.findMany({ where: { tenantId: dst }, select: { employeeCode: true } })).map((e) => e.employeeCode))
    for (const e of srcEmployees) {
      if (!taken.has(e.employeeCode)) { taken.add(e.employeeCode); continue }
      await tx.hrEmployee.update({ where: { id: e.id }, data: { employeeCode: freeName(`${e.employeeCode}-${srcSlug}`, taken) } })
      employeeCodesRenamed++
    }
  }
  // Interns (owner, 2026-11-06): intern codes and certificate numbers are unique per company.
  const srcInterns = await tx.intern.findMany({ where: { tenantId: src }, select: { id: true, internCode: true } })
  if (srcInterns.length > 0) {
    const taken = new Set((await tx.intern.findMany({ where: { tenantId: dst }, select: { internCode: true } })).map((e) => e.internCode))
    for (const e of srcInterns) {
      if (!taken.has(e.internCode)) { taken.add(e.internCode); continue }
      await tx.intern.update({ where: { id: e.id }, data: { internCode: freeName(`${e.internCode}-${srcSlug}`, taken) } })
    }
  }
  const srcCerts = await tx.internCertificate.findMany({ where: { tenantId: src }, select: { id: true, number: true } })
  if (srcCerts.length > 0) {
    const taken = new Set((await tx.internCertificate.findMany({ where: { tenantId: dst }, select: { number: true } })).map((c) => c.number))
    for (const c of srcCerts) {
      if (!taken.has(c.number)) { taken.add(c.number); continue }
      await tx.internCertificate.update({ where: { id: c.id }, data: { number: freeName(`${c.number}-${srcSlug}`, taken) } })
    }
  }
  // Org units: unique per (company, kind, name). Records, employees and
  // positions name a unit by id, so a clash renames rather than collapses.
  const srcUnits = await tx.hrOrgUnit.findMany({ where: { tenantId: src }, select: { id: true, kind: true, name: true } })
  if (srcUnits.length > 0) {
    const dstUnits = await tx.hrOrgUnit.findMany({ where: { tenantId: dst }, select: { kind: true, name: true } })
    const takenByKind = new Map<string, Set<string>>()
    for (const u of dstUnits) {
      if (!takenByKind.has(u.kind)) takenByKind.set(u.kind, new Set())
      takenByKind.get(u.kind)!.add(u.name)
    }
    for (const u of srcUnits) {
      if (!takenByKind.has(u.kind)) takenByKind.set(u.kind, new Set())
      const taken = takenByKind.get(u.kind)!
      if (!taken.has(u.name)) { taken.add(u.name); continue }
      await tx.hrOrgUnit.update({ where: { id: u.id }, data: { name: freeName(`${u.name} (${srcSlug})`, taken) } })
    }
  }
  // Form versions: unique per (company, section, version); records carry the
  // version they were filled on.
  const srcForms = await tx.hrFormDefinition.findMany({ where: { tenantId: src }, select: { id: true, section: true, version: true } })
  if (srcForms.length > 0) {
    const dstForms = await tx.hrFormDefinition.findMany({ where: { tenantId: dst }, select: { section: true, version: true, isActive: true } })
    for (const section of new Set(srcForms.map((f) => f.section))) {
      const theirs = dstForms.filter((f) => f.section === section)
      if (theirs.length === 0) continue
      const offset = Math.max(...theirs.map((f) => f.version))
      const dstActive = theirs.some((f) => f.isActive)
      // Highest first, so a shifted version never lands on one not yet moved.
      for (const f of srcForms.filter((x) => x.section === section).sort((a, b) => b.version - a.version)) {
        await tx.hrFormDefinition.update({
          where: { id: f.id },
          data: { version: f.version + offset, ...(dstActive ? { isActive: false } : {}) },
        })
        await tx.hrRecord.updateMany({ where: { tenantId: src, section, formVersion: f.version }, data: { formVersion: f.version + offset } })
      }
    }
  }
  // Letter templates: the target's wins on a key.
  const srcLetters = await tx.hrLetterTemplate.findMany({ where: { tenantId: src }, select: { id: true, key: true } })
  if (srcLetters.length > 0) {
    const dstKeys = new Set((await tx.hrLetterTemplate.findMany({ where: { tenantId: dst }, select: { key: true } })).map((l) => l.key))
    for (const l of srcLetters) if (dstKeys.has(l.key)) await tx.hrLetterTemplate.delete({ where: { id: l.id } })
  }

  // The buyers list (owner, 2026-11-10): a login listed in both companies keeps the target's row.
  const dstBuyers = (await tx.poBuyer.findMany({ where: { tenantId: dst }, select: { userId: true } })).map((b) => b.userId)
  if (dstBuyers.length > 0) await tx.poBuyer.deleteMany({ where: { tenantId: src, userId: { in: dstBuyers } } })
  const repoint: Array<{
    updateMany(args: { where: { tenantId: string }; data: { tenantId: string } }): Promise<unknown>
  }> = [
    // Refused postings and stock failures follow their documents.
    tx.exceptionFlag,
    // Tax and statutory payments (clashes refused in assertMergeable).
    tx.salesTaxPayment,
    // Payments, references and the bank's own records.
    tx.raastReceipt, tx.terminalCharge, tx.bankSmsDevice, tx.bankSmsAlert, tx.depositDrop, tx.depositDropShift, tx.bankStatementImport,
    // Bank reconciliation statements (owner, 2026-11-05): follow the bank's company (the bank moves too).
    tx.bankReconciliation, tx.bankReconciliationAdjustment, tx.bankReconBookMark,
    tx.supplierCreditApplication,
    // Internal payment classification (2026-10-20): a label on the entry, follows the entry's company.
    tx.paymentClassification,
    // Sub-accounts and their line tags (2026-10-23): follow the account / entry's company.
    tx.subAccount, tx.journalLineSubAccount,
    // Shift corrections (2026-10-21): a set and its items follow their shift's company.
    tx.shiftCorrection, tx.shiftCorrectionItem,
    // Social pages per brand (2026-10-26): follow the brand's company.
    tx.socialConnection,
    // Kitchen station changes waiting for the CEO (owner C3, 2026-10-26): follow the brand's company.
    tx.stationChangeRequest,
    // HR's login offboards waiting for the CEO (owner, 2026-11-05): follow the login's company.
    tx.loginOffboardRequest,
    // Employee deletes waiting for the CEO (owner, 2026-11-05): follow the employee's company.
    tx.employeeDeleteRequest,
    // Paid cash vouchers finance asked to void (owner, 2026-11-18): follow the voucher's company.
    tx.cashVoucherVoidRequest,
    // Requests to reopen a closed period (owner, 2026-11-24): follow the company whose books they are about.
    tx.periodReopenRequest,
    // Ledger-account merges and their moved-line records, and a company's shareholders (owner, 2026-11-24).
    tx.accountMerge, tx.accountMergeLine, tx.shareholder,
    // Cost splits (owner, 2026-11-07): a split follows its source company, a share its receiving company (a company
    // with inter-company activity is refused above, MERGE_HAS_INTERCOMPANY — listed so nothing is ever stranded).
    tx.costSplit, tx.costSplitShare,
    // The buyers list (owner, 2026-11-10): follows its company (twins dropped above).
    tx.poBuyer,
    // Events (owner, 2026-12-10): an event and its cost lines follow their company.
    tx.businessEvent, tx.businessEventCost,
    // Journals between companies (owner, 2026-11-12): a draft follows the company it waits in (sourceTenantId and an
    // account's relatedTenantId are moved below).
    tx.intercompanyJournalDraft,
    // Performance appraisal (owner, 2026-11-06): cycles, templates and evaluations follow their company.
    tx.performanceCycle, tx.performanceTemplate, tx.performanceEvaluation,
    // Intern Management (owner, 2026-11-06): the register, history, attendance, stipend runs / slips and certificates
    // follow their company (codes / numbers renamed above, a stipend month in both refused in assertMergeable).
    tx.intern, tx.internEvent, tx.internAttendance, tx.internPayrollRun, tx.internStipendSlip, tx.internCertificate,
    // Cook timers on the station screen (owner B12, 2026-10-26): follow the order's company.
    tx.kitchenTimer,
    // Sales sessions (2026-10-22): per brand, follow the brand's company.
    tx.menuSession,
    // Booking guests by invite link (owner, 2026-10-26): follow the brand's company.
    tx.reservationGuest,
    // Overbooks waiting for the CEO (owner C10, 2026-10-26): follow the brand's company.
    tx.reservationOverbookRequest,
    // Guest-list downloads waiting for the CEO (owner, 2026-10-27): follow the requester's company.
    tx.customerExportRequest,
    // Customer money.
    tx.giftCard, tx.walletTransaction, tx.tipPool, tx.taxInvoice,
    // HR back office.
    tx.hrOrgUnit, tx.hrFormDefinition, tx.hrLetterTemplate, tx.hrEmployee, tx.hrPayrollRun, tx.hrPayslip, tx.hrRecord, tx.hrDocument,
    // Attendance by work location (2026-10-15): work locations (unique per employee + location, so a straight
    // repoint — the locations move with the company) and the punch log's company.
    tx.hrWorkLocation, tx.clockLog,
  ]
  for (const model of repoint) {
    await model.updateMany({ where: { tenantId: src }, data: { tenantId: dst } })
  }
  // Journals between companies: the other side of a draft, and accounts linked to the merged company, follow it; a
  // draft that now sits in its own source company is no longer between companies.
  await tx.intercompanyJournalDraft.updateMany({ where: { sourceTenantId: src }, data: { sourceTenantId: dst } })
  await tx.intercompanyJournalDraft.updateMany({ where: { tenantId: dst, sourceTenantId: dst, status: 'pending' }, data: { status: 'withdrawn', note: 'The two companies were combined' } })
  await tx.account.updateMany({ where: { relatedTenantId: src }, data: { relatedTenantId: dst } })
  await tx.account.updateMany({ where: { tenantId: dst, relatedTenantId: dst }, data: { relatedTenantId: null, relatedAccountCode: null } })
  return { loyaltyAccountsCombined, walletsCombined, taxInvoiceNumbersRenamed, employeeCodesRenamed }
}

/** 422 TEST_COMPANY_MIX when the tenant has a live head-office link on either side. */
async function assertNoLiveHeadOfficeLinks(db: typeof prisma | MergeTx, id: string): Promise<void> {
  const live = await db.headOfficeLink.count({ where: { endedAt: null, OR: [{ tenantId: id }, { companyTenantId: id }] } })
  if (live > 0) {
    throw new AppError(
      'TEST_COMPANY_MIX',
      'This company is linked to a head office (or is one with linked companies). A head office and the companies it serves are all test or all real — end the links before switching test mode.',
      422,
      { liveLinks: live },
    )
  }
}

export async function tenantRoutes(fastify: FastifyInstance) {
  // ── Templates catalogue (public — needed for signup wizard) ─────────────
  fastify.get('/templates', async () => {
    return TEMPLATES.map((t) => ({
      key: t.key, emoji: t.emoji, label: t.label, blurb: t.blurb,
      conceptType: t.conceptType, primaryColor: t.primaryColor,
      stationCount: t.stations.length, categoryCount: t.categories.length,
      itemCount: t.items.length,
    }))
  })

  // ── List tenants (admin only — internal dashboard for the SaaS owner).
  // Scoped to the companies the operator belongs to: a company they are not
  // a member of is not theirs to list, admin role or not.
  fastify.get('/', { preHandler: requireAuth(...ADMIN_ONLY) }, async (req) => {
    return prisma.tenant.findMany({
      where: { deletedAt: null, id: { in: req.staffUser!.memberTenantIds } },
      include: {
        _count: { select: { concepts: true, users: true } },
      },
      orderBy: { createdAt: 'desc' },
    })
  })

  // ── Get current tenant (whoever the logged-in user belongs to) ──────────
  fastify.get('/me', { preHandler: requireAuth(...ALL_STAFF) }, async (req) => {
    const user = await prisma.user.findUnique({
      where: { id: req.staffUser!.id },
      select: { tenantId: true },
    })
    if (!user?.tenantId) return null
    return prisma.tenant.findUnique({
      where: { id: user.tenantId },
      include: { _count: { select: { concepts: true, users: true } } },
    })
  })

  // ── List tenants the current user is a member of (multi-tenant switcher)
  fastify.get('/mine', { preHandler: requireAuth(...ALL_STAFF) }, async (req) => {
    const user = await prisma.user.findUnique({
      where: { id: req.staffUser!.id },
      select: { tenantId: true },
    })
    // Only the companies this person belongs to — the CEO role included
    // (UI-11). This used to hand every admin EVERY company, with its name,
    // slug, brand count and staff count, so each company's CEO could read the
    // others' and was offered them in Add staff. Belonging is the auth
    // middleware's memberTenantIds (TenantMember rows + the primary company),
    // the same set every write is scoped to — so a company that shows here is
    // exactly one the operator can act in. A CEO who runs several companies is
    // a member of each (POST /tenants makes the creator one). An empty set
    // lists nothing.
    const ids = req.staffUser!.memberTenantIds
    if (ids.length === 0) return []
    // serviceClient on purpose: the filter IS the membership set, but under
    // the company lock (RLS) the request's context holds only the companies
    // in view (one, outside portfolio mode), which hid the others here.
    const [tenants, memberships] = await Promise.all([
      serviceClient.tenant.findMany({
        where: { id: { in: ids }, deletedAt: null },
        include: { _count: { select: { concepts: true, users: true } } },
      }),
      serviceClient.tenantMember.findMany({
        where: { userId: req.staffUser!.id, tenantId: { in: ids } },
        select: { tenantId: true, role: true, createdAt: true },
      }),
    ])
    const membership = new Map(memberships.map((m) => [m.tenantId, m]))
    // Membership order first (as before), then a primary with no member row.
    const order = (id: string) => membership.get(id)?.createdAt.getTime() ?? Number.MAX_SAFE_INTEGER
    return tenants
      .sort((a, b) => order(a.id) - order(b.id) || a.createdAt.getTime() - b.createdAt.getTime())
      .map((t) => ({
        ...t,
        kind:     t.kind, // 'company' | 'head_office' (D1). Reach is on /permissions/me, never here.
        role:     membership.get(t.id)?.role ?? 'member',
        isActive: t.id === user?.tenantId,
      }))
  })

  // ── Create a new tenant (authenticated operator only — used by the
  // in-house onboarding wizard for adding a new brand/JV). Switches the
  // user's active tenant to the newly created one so subsequent wizard
  // steps populate it.
  //
  // `isTest: true` makes a TEST company (owner, 2026-10-14; lib/testCompany.ts)
  // — the CEO (role admin) only, else 403 TEST_COMPANY_CEO_ONLY. Its fiscal
  // reporting is switched off at once (audited, reason "Test company").
  //
  // Creating a company is the CEO's only (owner, 2026-10-15; D1 §6.7) and it
  // is always a trading company (kind 'company') — a head office is made on
  // POST /head-offices.
  fastify.post('/', { preHandler: requireAuth(...ADMIN_ONLY) }, async (req, reply) => {
    const body = z.object({
      name:        z.string().min(1).max(200),
      industry:    z.string().max(40).nullable().optional(),
      countryCode: z.string().length(2).default('PK'),
      timezone:    z.string().max(64).default('Asia/Karachi'),
      isTest:      z.boolean().optional(),
    }).parse(req.body)
    if (body.isTest === true && req.staffUser!.role !== 'admin') {
      throw new AppError('TEST_COMPANY_CEO_ONLY', 'Only the CEO can make a test company.', 403)
    }
    const isTest = body.isTest === true

    const slug = await uniqueSlug(body.name, 'tenant')

    // serviceClient on purpose: the new company is in no request's company
    // set yet, so under the company lock (RLS) tenants_rls' WITH CHECK
    // refused it. The CEO-only guard above is the authority; the creator
    // becomes its owner member in the same transaction, and the request may
    // touch it from here on.
    const tenant = await serviceClient.$transaction(async (tx) => {
      const t = await tx.tenant.create({
        data: {
          slug, name: body.name,
          industry:    body.industry ?? null,
          countryCode: body.countryCode,
          currency:    body.countryCode === 'PK' ? 'PKR' : 'USD',
          timezone:    body.timezone,
          isTest,
          kind:        'company',
        },
      })
      await tx.tenantMember.create({
        data: { userId: req.staffUser!.id, tenantId: t.id, role: 'owner' },
      })
      // Switch active tenant to the new one
      await tx.user.update({ where: { id: req.staffUser!.id }, data: { tenantId: t.id } })
      // A test company never files with FBR/SRB: its fiscal switch is
      // written OFF in the same transaction as the company (fr-3), so a test
      // company can never exist with reporting required.
      const fiscalRow = isTest ? await seedFiscalReportingOffTx(tx, t.id, req.staffUser!.id) : null
      return { ...t, fiscalRowId: fiscalRow?.id ?? null }
    })
    const { fiscalRowId, ...created } = tenant
    appendRlsTenantIds([created.id])
    if (isTest) {
      invalidateTestTenants()
      await audit({
        category: 'identity', action: 'tenant.test_mode', entity: 'Tenant', entityId: created.id,
        userId: req.staffUser!.id, userEmail: req.staffUser!.email, tenantId: created.id,
        before: null, after: { isTest: true }, metadata: { reason: 'Created as a test company' },
      })
      await audit({
        category: 'identity', action: 'fiscal.reporting_required', entity: 'PosConnector', entityId: fiscalRowId ?? created.id,
        userId: req.staffUser!.id, userEmail: req.staffUser!.email, tenantId: created.id,
        before: { fiscalReportingRequired: true }, after: { fiscalReportingRequired: false },
        metadata: { reason: 'Test company', heldCount: 0 },
      })
    }
    return reply.status(201).send(created)
  })

  // ── Switch active tenant (verifies membership) ──────────────────────────
  //
  // Belonging = a TenantMember row OR the caller's own current users.tenantId
  // (the auth middleware's memberTenantIds). Switching overwrites
  // users.tenantId, so the company being switched AWAY from is first written
  // down as a real membership: a login tied to its company only through
  // users.tenantId used to lose that company on its first switch, with no
  // in-app way back (AUTH-R1). Records a company the caller already belongs
  // to — grants nothing new.
  fastify.post<{ Params: { id: string } }>('/switch/:id', { preHandler: requireAuth(...ALL_STAFF) }, async (req, reply) => {
    const userId = req.staffUser!.id
    const target = req.params.id
    const me = await prisma.user.findUnique({ where: { id: userId }, select: { tenantId: true } })
    const membership = await prisma.tenantMember.findUnique({
      where: { userId_tenantId: { userId, tenantId: target } },
      select: { id: true },
    })
    if (!membership && me?.tenantId !== target) {
      return reply.status(403).send({ error: { code: 'NOT_A_MEMBER', message: 'You are not a member of this tenant' } })
    }
    const live = await prisma.tenant.findFirst({ where: { id: target, deletedAt: null }, select: { id: true } })
    if (!live) return reply.status(403).send({ error: { code: 'NOT_A_MEMBER', message: 'You are not a member of this tenant' } })
    await prisma.$transaction(async (tx) => {
      for (const tid of new Set([me?.tenantId, target])) {
        if (!tid) continue
        await tx.tenantMember.upsert({
          where:  { userId_tenantId: { userId, tenantId: tid } },
          create: { userId, tenantId: tid, role: 'member' },
          update: {},
        })
      }
      await tx.user.update({ where: { id: userId }, data: { tenantId: target } })
    })
    return { activeTenantId: target }
  })

  // ── Combine companies — moves everything from `sourceId` into `targetId`,
  // soft-deletes the source. Admin only, and the caller must be a member of
  // BOTH companies — a foreign id 404s rather than confirming it exists.
  // Everything anchored on a tenantId column moves in the same transaction:
  // brands, staff, memberships, locations, suppliers, inventory, riders, bank
  // accounts, modifier templates, webhooks, domains, capex/opex/pro-forma rows,
  // workforce rows, storefront content (pages, brand kits, pop-ups) and the
  // Library, and the per-company singleton configs. Concept-scoped data
  // (orders, items, etc.) follows its brand. Where the target already holds a
  // row with the same company-keyed unique key the target's row wins and the
  // source's duplicate is dropped — except kitchen staff, where the merge is
  // refused so two people's payroll history is never silently collapsed.
  // Finance wave B: the fixed-asset register, FIFO lots / movements / GRNI,
  // card payouts, receivables + bad-debt write-offs and petty cash / cash
  // requests move too (mergeFinanceTables), and so do exception flags, tax
  // payments, Raast / card-machine / bank-SMS records, deposit drops, gift
  // cards, loyalty and wallets, tip pools, tax invoices and the HR back office
  // (mergeMoneyAndHrTables); a system supplier both have is absorbed by the
  // target's (mergeSystemSuppliers). assertMergeable refuses a merge the books
  // cannot absorb (inter-company activity, a fiscal-year clash, clashing
  // card-payout days, tax payments, payment references or HR rows). When only one company holds its stock on FIFO
  // lots, the other is cut over first so the merged items all live on lots.
  fastify.post('/merge', { preHandler: requireAuth(...ADMIN_ONLY) }, async (req, reply) => {
    const body = z.object({
      sourceId: z.string().min(1),
      targetId: z.string().min(1),
    }).parse(req.body)
    if (body.sourceId === body.targetId) {
      return reply.status(400).send({ error: { code: 'SAME_TENANT', message: 'Source and target must differ' } })
    }
    const src = body.sourceId
    const dst = body.targetId
    // memberTenantIds = every company the operator belongs to (non-GET, so
    // never narrowed by the active-company header). Checked before any DB
    // read so a guessed id never confirms a company exists.
    for (const id of [src, dst]) {
      if (!req.staffUser!.memberTenantIds.includes(id)) throw new NotFoundError('Tenant', id)
    }
    const live = await prisma.tenant.findMany({
      where: { id: { in: [src, dst] }, deletedAt: null },
      select: { id: true },
    })
    for (const id of [src, dst]) {
      if (!live.some((t) => t.id === id)) throw new NotFoundError('Tenant', id)
    }

    await assertMergeable(prisma, src, dst)
    // FIFO lots: a company on lots and one not would leave the merged items
    // half on lots (or cut over twice) — cut the other one over first.
    const [srcFifo, dstFifo] = await Promise.all([readFifoCutoverAt(prisma, src), readFifoCutoverAt(prisma, dst)])
    if ((srcFifo || dstFifo) && !(srcFifo && dstFifo)) {
      await ensureFifoReady(src)
      await ensureFifoReady(dst)
    }
    const srcSlug = (await prisma.tenant.findUniqueOrThrow({ where: { id: src }, select: { slug: true } })).slug
    const dstName = (await prisma.tenant.findUniqueOrThrow({ where: { id: dst }, select: { name: true } })).name

    const result = await prisma.$transaction(async (tx) => {
      await assertMergeable(tx, src, dst)
      // Refuse before any write if a kitchen staffer (unique per company on
      // CNIC) exists on both sides.
      const srcStaff = await tx.kitchenStaff.findMany({ where: { tenantId: src }, select: { cnic: true } })
      if (srcStaff.length > 0) {
        const dstStaff = await tx.kitchenStaff.findMany({
          where: { tenantId: dst, cnic: { in: srcStaff.map((s) => s.cnic) } },
          select: { cnic: true },
        })
        if (dstStaff.length > 0) {
          throw new ConflictError(
            `Kitchen staff with CNIC ${dstStaff.map((s) => s.cnic).join(', ')} exist in both companies — resolve them before merging`,
          )
        }
      }

      // Night audit (2026-10-16): BEFORE the brands move (the source's sales
      // days are read from its own orders) — the target's locked days that
      // gain the source's sales reopen, the source's rows fold in or move
      // (nightAudit/service.ts mergeNightAuditDaysTx).
      const { mergeNightAuditDaysTx } = await import('../nightAudit/service.js')
      const nightAudit = await mergeNightAuditDaysTx(tx, src, dst)

      // One sales account per brand (2026-10-17): a source brand's own sales
      // account whose code the target already uses is renumbered first, so the
      // code-by-code account merge below never folds two brands' sales together.
      const { renumberClashingBrandAccountsTx } = await import('../accounting/brandRevenueAccount.js')
      const brandAccountsRenumbered = await renumberClashingBrandAccountsTx(tx, src, dst)

      const conceptsMoved = await tx.concept.updateMany({
        where: { tenantId: src }, data: { tenantId: dst },
      })
      const usersMoved = await tx.user.updateMany({
        where: { tenantId: src }, data: { tenantId: dst },
      })
      // Move memberships — but preserve unique (userId, tenantId). Drop members
      // already in target; otherwise repoint to target.
      const sourceMembers = await tx.tenantMember.findMany({ where: { tenantId: src } })
      for (const m of sourceMembers) {
        const exists = await tx.tenantMember.findUnique({
          where: { userId_tenantId: { userId: m.userId, tenantId: dst } },
        })
        if (exists) {
          await tx.tenantMember.delete({ where: { id: m.id } })
        } else {
          await tx.tenantMember.update({ where: { id: m.id }, data: { tenantId: dst } })
        }
      }

      // Company master data with no company-keyed unique constraint (kitchen
      // staff included — CNIC clashes were refused above): a straight repoint.
      // The ledger merges account-by-account: both companies run the same
      // code numbers (4001, 1010, …) on separate rows, so every journal line
      // pointing at a source account is repointed to the destination's account
      // with the same code before the entries move. A code the destination
      // doesn't have is carried across as-is. Source accounts are then retired.
      // Inter-company pair accounts with no entries (assertMergeable refused
      // any with entries) are lazy — ensurePairAccounts re-creates them — so
      // the source's, and the target's facing the source, are dropped first:
      // they would otherwise land on another pair's code or face themselves.
      await tx.account.deleteMany({
        where: { controlledBy: 'intercompany', OR: [{ tenantId: src }, { tenantId: dst, counterpartyTenantId: src }] },
      })
      const accountRemap = new Map<string, string>()
      const srcAccounts = await tx.account.findMany({
        where: { tenantId: src }, select: { id: true, code: true },
      })
      if (srcAccounts.length > 0) {
        const dstAccounts = await tx.account.findMany({
          where: { tenantId: dst, code: { in: srcAccounts.map((a) => a.code) } },
          select: { id: true, code: true },
        })
        const dstByCode = new Map(dstAccounts.map((a) => [a.code, a.id]))
        for (const a of srcAccounts) {
          const twin = dstByCode.get(a.code)
          if (twin) {
            // Sub-accounts (2026-10-23) follow their account onto the twin: one of the same name / employee there
            // absorbs the source's tags, otherwise it moves.
            for (const sa of await tx.subAccount.findMany({ where: { accountId: a.id } })) {
              const same = await tx.subAccount.findFirst({ where: { accountId: twin, OR: [{ name: sa.name }, ...(sa.employeeId ? [{ employeeId: sa.employeeId }] : [])] }, select: { id: true } })
              if (same) {
                await tx.journalLineSubAccount.updateMany({ where: { subAccountId: sa.id }, data: { subAccountId: same.id } })
                await tx.subAccount.delete({ where: { id: sa.id } })
              } else {
                await tx.subAccount.update({ where: { id: sa.id }, data: { accountId: twin } })
              }
            }
            await tx.journalLine.updateMany({ where: { accountId: a.id }, data: { accountId: twin } })
            await tx.account.delete({ where: { id: a.id } })
            accountRemap.set(a.id, twin)
          } else {
            await tx.account.update({ where: { id: a.id }, data: { tenantId: dst } })
          }
        }
      }

      // A system supplier both companies have: the target's absorbs the source's
      // (before the supplier repoint, which would hit the per-company unique key).
      const systemSuppliersAbsorbed = await mergeSystemSuppliers(tx, src, dst, srcSlug)

      // Voucher numbers (JV / PV / RV, accounting/voucherNumbers.ts) are per company: the source's entries continue
      // after the target's last number of each kind, in their own order — never two JV-00001 in one company.
      // Two steps so the per-company unique keys never clash midway (negative placeholders first).
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${dst}::text), hashtext('journal-voucher-seq'))`
      await tx.$executeRaw`UPDATE journal_entries SET "voucherSeq" = -"voucherSeq", "voucherNo" = 'merging-' || id WHERE "tenantId" = ${src} AND "voucherKind" IS NOT NULL`
      await tx.$executeRaw`
        WITH mx AS (SELECT "voucherKind" AS k, MAX("voucherSeq") AS m FROM journal_entries WHERE "tenantId" = ${dst} AND "voucherKind" IS NOT NULL GROUP BY 1),
             s AS (SELECT id, "voucherKind" AS k, ROW_NUMBER() OVER (PARTITION BY "voucherKind" ORDER BY -"voucherSeq") AS rn
                     FROM journal_entries WHERE "tenantId" = ${src} AND "voucherKind" IS NOT NULL)
        UPDATE journal_entries e
           SET "voucherSeq" = COALESCE(mx.m, 0) + s.rn,
               "voucherNo"  = s.k || '-' || lpad((COALESCE(mx.m, 0) + s.rn)::text, 5, '0')
          FROM s LEFT JOIN mx ON mx.k = s.k
         WHERE e.id = s.id`

      // Kitchen flow (2026-10-26): one live stock item per servd master per company — a source item whose ingredient
      // the target already stocks is unlinked (kept, never merged: a person merges the two stock items), then moves.
      await tx.$executeRaw`
        UPDATE inventory_items s SET "masterIngredientId" = NULL
         WHERE s."tenantId" = ${src} AND s."masterIngredientId" IS NOT NULL AND s."deletedAt" IS NULL
           AND EXISTS (SELECT 1 FROM inventory_items d WHERE d."tenantId" = ${dst} AND d."deletedAt" IS NULL AND d."masterIngredientId" = s."masterIngredientId")`
      // Brands whose recipes the source owned are now owned by the target (none left pointing at itself).
      await tx.concept.updateMany({ where: { recipeOwnerTenantId: src }, data: { recipeOwnerTenantId: dst } })
      await tx.$executeRaw`UPDATE concepts SET "recipeOwnerTenantId" = NULL WHERE "recipeOwnerTenantId" = "tenantId"`
      await tx.concept.updateMany({ where: { recipeViewerTenantId: src }, data: { recipeViewerTenantId: dst } })
      await tx.$executeRaw`UPDATE concepts SET "recipeViewerTenantId" = NULL WHERE "recipeViewerTenantId" = "tenantId"`
      // Guest tag catalogue (B8, 2026-10-26): a tag name both companies have is ONE tag after the merge — the
      // source's tag on a guest moves to the target's entry, then the source's twin entry goes.
      const srcTagTypes = await tx.guestTagType.findMany({ where: { tenantId: src } })
      for (const t of srcTagTypes) {
        const twin = await tx.guestTagType.findUnique({ where: { tenantId_nameKey: { tenantId: dst, nameKey: t.nameKey } } })
        if (!twin) continue
        await tx.guestTag.updateMany({ where: { tagTypeId: t.id }, data: { tagTypeId: twin.id, tenantId: dst } })
        await tx.guestTagType.delete({ where: { id: t.id } })
      }
      await tx.guestTag.updateMany({ where: { tenantId: src }, data: { tenantId: dst } })
      // Marketing boards are unique by name per company: a source board whose name the target already uses keeps its
      // cards and is renamed "<name> (<source company>)" before the repoint below.
      {
        const dstNames = new Set((await tx.marketingBoard.findMany({ where: { tenantId: dst }, select: { name: true } })).map((b) => b.name))
        for (const b of await tx.marketingBoard.findMany({ where: { tenantId: src }, select: { id: true, name: true } })) {
          if (!dstNames.has(b.name)) continue
          let name = `${b.name} (${srcSlug})`.slice(0, 120)
          for (let n = 2; dstNames.has(name); n++) name = `${b.name} (${srcSlug} ${n})`.slice(0, 120)
          dstNames.add(name)
          await tx.marketingBoard.update({ where: { id: b.id }, data: { name } })
        }
      }
      const repoint: Array<{
        updateMany(args: { where: { tenantId: string }; data: { tenantId: string } }): Promise<unknown>
      }> = [
        // Kitchen flow: recipe owners and the daily par per outlet.
        tx.recipe, tx.parTarget, tx.guestTagType,
        tx.location, tx.inventoryItem, tx.supplier, tx.rider, tx.modifierTemplate,
        tx.bankAccount, tx.kdsDevice, tx.webhookSubscription, tx.domain,
        tx.deliveryZone, tx.notificationTemplate, tx.scheduledReport, tx.shift,
        tx.journalEntry, tx.periodLock,
        tx.capitalLedgerEntry, tx.capexProject, tx.opexCategory, tx.proForma, tx.projection,
        tx.position, tx.kitchenStaff, tx.kitchenPayrollRun, tx.complianceViolation,
        // Storefront content (pages, brand kits, pop-ups) and the Library
        // (images, videos, fonts, copy): slug / id are global, so a straight
        // repoint — a brand kit's library: fonts move with it.
        tx.siteLayout, tx.mediaAsset,
        // Feedback and the public contact inbox (SEO round 1): contact
        // messages carry only the company, brand feedback the brand's company.
        tx.feedbackEntry,
        // Marketing (gap closed 2026-11-03): calendar events / board cards, CRM campaigns and promo codes (a live-code
        // clash is refused in assertMergeable) — they were not moved before and stayed on the deleted company.
        tx.contentEvent, tx.campaign, tx.promoCode,
        // Marketing board + intern tracker (owner, 2026-11-03): boards (a same-named board is renamed first, below),
        // card resources / comments / file links, tracker records (one per employee — employees move with the
        // company, so no clash), weekly notes and monthly reviews.
        tx.marketingBoard, tx.contentEventResource, tx.contentEventComment, tx.contentEventMedia,
        tx.marketingTrackee, tx.marketingCheckIn, tx.marketingReview,
      ]
      for (const model of repoint) {
        await model.updateMany({ where: { tenantId: src }, data: { tenantId: dst } })
      }

      // Finance wave B tables (see mergeFinanceTables).
      const finance = await mergeFinanceTables(tx, src, dst, srcSlug)
      // Flags, tax payments, payments / references, customer money, tax
      // invoices and the HR back office (see mergeMoneyAndHrTables).
      const money = await mergeMoneyAndHrTables(tx, src, dst, srcSlug)
      // Strikes, bans, rider job events and fleet agreements (see mergeDeliveryTables).
      const delivery = await mergeDeliveryTables(tx, src, dst, { actorId: req.staffUser!.id, targetName: dstName })
      // Journal requests and POS connector changes (see mergeRequestTables).
      const requests = await mergeRequestTables(tx, src, dst, accountRemap)

      // Per-company singleton configs — unique on (tenantId, scope, scopeId).
      // The target's row wins on a clash; the source's duplicate is dropped.
      // Concept-scoped rows can't clash: their scopeId is a brand that just
      // moved with the source.
      const singletons: Array<{
        findMany(args: { where: { tenantId: string }; select: { id: true; scope: true; scopeId: true } }):
          Promise<Array<{ id: string; scope: string; scopeId: string | null }>>
        update(args: { where: { id: string }; data: { tenantId: string } }): Promise<unknown>
        delete(args: { where: { id: string } }): Promise<unknown>
      }> = [tx.refundPolicy, tx.reservationPolicy, tx.receiptConfig, tx.operationsConfig]
      const scopeKey = (r: { scope: string; scopeId: string | null }) => `${r.scope}:${r.scopeId ?? ''}`
      for (const model of singletons) {
        const srcRows = await model.findMany({ where: { tenantId: src }, select: { id: true, scope: true, scopeId: true } })
        if (srcRows.length === 0) continue
        const dstRows = await model.findMany({ where: { tenantId: dst }, select: { id: true, scope: true, scopeId: true } })
        const taken = new Set(dstRows.map(scopeKey))
        for (const r of srcRows) {
          if (taken.has(scopeKey(r))) await model.delete({ where: { id: r.id } })
          else await model.update({ where: { id: r.id }, data: { tenantId: dst } })
        }
      }

      // Wage settings: one row per company.
      const srcWages = await tx.wageSettings.findUnique({ where: { tenantId: src }, select: { id: true } })
      if (srcWages) {
        const dstWages = await tx.wageSettings.findUnique({ where: { tenantId: dst }, select: { id: true } })
        if (dstWages) await tx.wageSettings.delete({ where: { id: srcWages.id } })
        else await tx.wageSettings.update({ where: { id: srcWages.id }, data: { tenantId: dst } })
      }

      // Departments and shift bands are unique per (company, name) and are
      // referenced by positions: a same-named row on the target absorbs the
      // source's positions, otherwise the row itself moves.
      const srcDepts = await tx.department.findMany({ where: { tenantId: src }, select: { id: true, name: true } })
      if (srcDepts.length > 0) {
        const dstDepts = await tx.department.findMany({ where: { tenantId: dst }, select: { id: true, name: true } })
        const twinByName = new Map(dstDepts.map((d) => [d.name, d.id]))
        for (const d of srcDepts) {
          const twin = twinByName.get(d.name)
          if (twin) {
            await tx.position.updateMany({ where: { departmentId: d.id }, data: { departmentId: twin } })
            await tx.department.delete({ where: { id: d.id } })
          } else {
            await tx.department.update({ where: { id: d.id }, data: { tenantId: dst } })
          }
        }
      }
      const srcBands = await tx.shiftBand.findMany({ where: { tenantId: src }, select: { id: true, name: true } })
      if (srcBands.length > 0) {
        const dstBands = await tx.shiftBand.findMany({ where: { tenantId: dst }, select: { id: true, name: true } })
        const twinByName = new Map(dstBands.map((b) => [b.name, b.id]))
        for (const b of srcBands) {
          const twin = twinByName.get(b.name)
          if (twin) {
            await tx.position.updateMany({ where: { shiftBandId: b.id }, data: { shiftBandId: twin } })
            await tx.shiftBand.delete({ where: { id: b.id } })
          } else {
            await tx.shiftBand.update({ where: { id: b.id }, data: { tenantId: dst } })
          }
        }
      }

      // Component par levels — unique on (tenantId, componentId, date); the
      // target's figure wins for a day it already tracks.
      const srcPars = await tx.componentParLevel.findMany({
        where: { tenantId: src }, select: { id: true, componentId: true, date: true },
      })
      if (srcPars.length > 0) {
        const dstPars = await tx.componentParLevel.findMany({
          where: { tenantId: dst, componentId: { in: srcPars.map((p) => p.componentId) } },
          select: { componentId: true, date: true },
        })
        const parKey = (p: { componentId: string; date: Date }) => `${p.componentId}:${p.date.toISOString()}`
        const taken = new Set(dstPars.map(parKey))
        for (const p of srcPars) {
          if (taken.has(parKey(p))) await tx.componentParLevel.delete({ where: { id: p.id } })
          else await tx.componentParLevel.update({ where: { id: p.id }, data: { tenantId: dst } })
        }
      }

      // Inter-company contributions: repoint both ends. One that would now
      // pay the target from the target is meaningless and is closed out.
      await tx.tenantContribution.updateMany({ where: { sourceTenantId: src }, data: { sourceTenantId: dst } })
      await tx.tenantContribution.updateMany({ where: { destinationTenantId: src }, data: { destinationTenantId: dst } })
      await tx.tenantContribution.updateMany({
        where: { sourceTenantId: dst, destinationTenantId: dst, isActive: true },
        data: { isActive: false, endedAt: new Date() },
      })

      // Soft-delete the source tenant
      await tx.tenant.update({
        where: { id: src },
        data: { deletedAt: new Date(), isActive: false },
      })
      return { conceptsMoved: conceptsMoved.count, brandAccountsRenumbered: brandAccountsRenumbered.length, usersMoved: usersMoved.count, systemSuppliersAbsorbed, ...finance, ...money, ...delivery, ...requests, nightAuditDays: nightAudit }
    }, {
      // Many sequential statements — the default 5s interactive-transaction
      // budget is too tight for a company with real history.
      maxWait: 10_000,
      timeout: 60_000,
    })
    return result
  })

  // ── Update tenant — owner edits company name, industry, timezone, etc.
  // No password / no signup; this only mutates safe profile fields. The
  // onboarding wizard hits this on every "Continue". Only a company the
  // operator belongs to — a foreign id 404s rather than confirming it exists.
  // ── Test mode on / off (owner, 2026-10-14; lib/testCompany.ts) — the CEO
  // only, a reason, audited `tenant.test_mode`. ON switches fiscal reporting
  // off; OFF makes it required again (audited), so the company files from its
  // next sale. Membership-checked like PATCH /:id (foreign id → 404).
  fastify.patch<{ Params: { id: string } }>('/:id/test-mode', { preHandler: requireAuth(...ADMIN_ONLY) }, async (req) => {
    const body = z.object({
      isTest: z.boolean(),
      reason: z.string().trim().min(10).max(500),
    }).parse(req.body)
    if (!req.staffUser!.memberTenantIds.includes(req.params.id)) throw new NotFoundError('Tenant', req.params.id)
    const existing = await prisma.tenant.findFirst({
      where: { id: req.params.id, deletedAt: null },
      select: { id: true, isTest: true },
    })
    if (!existing) throw new NotFoundError('Tenant', req.params.id)
    // The flag and the fiscal switch are written in ONE transaction under the
    // connector lock (fr-3) — PUT /connectors/fiscal/reporting-required takes
    // the same lock and re-reads isTest there, so the two never disagree.
    // ON switches reporting off; OFF makes it required again and stamps
    // reportingRequiredSince, so the test sales are never filed (fr-2).
    const wantRequired = !body.isTest
    // Nothing to change: no write, never a no-op audit row.
    if (existing.isTest === body.isTest && (await fiscalReportingRequired(existing.id)) === wantRequired) {
      return { ...(await prisma.tenant.findUniqueOrThrow({ where: { id: existing.id } })), fiscalReportingRequired: wantRequired }
    }
    if (existing.isTest !== body.isTest) await assertNoLiveHeadOfficeLinks(prisma, existing.id)
    let wasTest = existing.isTest
    const fiscal = await setFiscalReportingRequired(existing.id, wantRequired, {
      userId: req.staffUser!.id, userEmail: req.staffUser!.email,
      reason: body.isTest ? `Test company: ${body.reason}` : `Test mode off: ${body.reason}`,
    }, {
      underLock: async (tx) => {
        const cur = await tx.tenant.findUniqueOrThrow({ where: { id: existing.id }, select: { isTest: true } })
        // A head office and the companies it serves are all test or all real
        // (D1): a tenant with a live link never flips.
        if (cur.isTest !== body.isTest) await assertNoLiveHeadOfficeLinks(tx, existing.id)
        wasTest = cur.isTest
        if (cur.isTest !== body.isTest) await tx.tenant.update({ where: { id: existing.id }, data: { isTest: body.isTest } })
        // A test company made real files from NOW, even if its switch was
        // somehow already on — never its test sales.
        return { stampSince: cur.isTest && !body.isTest }
      },
    })
    invalidateTestTenants()
    if (wasTest !== body.isTest) {
      await audit({
        category: 'identity', action: 'tenant.test_mode', entity: 'Tenant', entityId: existing.id,
        userId: req.staffUser!.id, userEmail: req.staffUser!.email, tenantId: existing.id,
        before: { isTest: wasTest }, after: { isTest: body.isTest }, metadata: { reason: body.reason },
      })
    }
    const updated = await prisma.tenant.findUniqueOrThrow({ where: { id: existing.id } })
    return { ...updated, fiscalReportingRequired: fiscal.fiscalReportingRequired, heldCount: fiscal.heldCount, heldNote: fiscal.heldNote }
  })

  fastify.patch<{ Params: { id: string } }>('/:id', { preHandler: requireAuth(...ADMIN_ONLY) }, async (req) => {
    const body = z.object({
      name:        z.string().min(1).max(200).optional(),
      industry:    z.string().max(40).nullable().optional(),
      countryCode: z.string().length(2).optional(),
      currency:    z.string().length(3).optional(),
      timezone:    z.string().max(64).optional(),
      // JV config: flip a tenant into JV mode and supply the partner shares.
      // Empty jvPartners (null) when isJointVenture=false. Frontend uses
      // this to render "Viva 60% / GS 40%" chips on every cost line.
      isJointVenture: z.boolean().optional(),
      jvPartners: z.array(z.object({
        label: z.string().min(1).max(80),
        pct:   z.number().min(0).max(100),
      })).nullable().optional(),
      // H29: the last month of the company's fiscal year (6 = 30 June). The
      // roll-forward is virtual, so a change re-presents every year at once.
      fiscalYearEndMonth: z.number().int().min(1).max(12).optional(),
      // Required to move the year end once the books were closed across one.
      reason: z.string().trim().max(500).optional(),
    }).parse(req.body)
    // memberTenantIds = every company the operator belongs to (non-GET, so
    // never narrowed by the active-company header).
    if (!req.staffUser!.memberTenantIds.includes(req.params.id)) throw new NotFoundError('Tenant', req.params.id)
    const existing = await prisma.tenant.findFirst({
      where: { id: req.params.id, deletedAt: null },
      select: { id: true, name: true, fiscalYearEndMonth: true },
    })
    if (!existing) throw new NotFoundError('Tenant', req.params.id)
    const { reason, fiscalYearEndMonth, ...profile } = body
    const fromMonth = existing.fiscalYearEndMonth ?? DEFAULT_FISCAL_YEAR_END_MONTH
    const fyChange = fiscalYearEndMonth !== undefined && fiscalYearEndMonth !== fromMonth
    // Once a close has spanned a year end (under the old or the new month),
    // a change re-presents closed years: the CEO says why, it is audited and
    // flagged.
    const afterYearEndClose = fyChange && await closedAcrossYearEnd(prisma, existing.id, [fromMonth, fiscalYearEndMonth!])
    if (afterYearEndClose && (reason?.length ?? 0) < 10) {
      throw new AppError(
        'FY_CHANGE_AFTER_YEAR_END_CLOSE',
        `${existing.name}'s books are already closed across a fiscal year end — moving the year end re-presents those closed years. Give a reason (at least 10 characters) to change it.`,
        409,
      )
    }
    const updated = await prisma.tenant.update({
      where: { id: existing.id },
      data: {
        ...profile,
        ...(fyChange ? { fiscalYearEndMonth } : {}),
        jvPartners: profile.jvPartners === undefined ? undefined : (profile.jvPartners ?? undefined),
      },
    })
    if (fyChange) {
      await audit({ category: 'accounting',
        action: 'tenant.fiscal_year_end',
        entity: 'Tenant',
        entityId: existing.id,
        userId: req.staffUser!.id, tenantId: existing.id,
        userEmail: req.staffUser!.email,
        before: { fiscalYearEndMonth: fromMonth },
        after: { fiscalYearEndMonth },
        metadata: { ip: req.ip, reason: reason ?? null, afterYearEndClose },
      })
      if (afterYearEndClose) {
        const { flagException } = await import('../../lib/exceptions.js')
        await flagException({
          tenantId: existing.id,
          kind: 'period_close_override',
          severity: 'high',
          title: `Fiscal year end moved after a year-end close (month ${fromMonth} → ${fiscalYearEndMonth})`,
          description: `${req.staffUser!.email} changed ${existing.name}'s fiscal year end from month ${fromMonth} to ${fiscalYearEndMonth} after its books were closed across a year end. `
            + `Retained earnings b/f and profit for the year are now split on the new boundary for every year, closed ones included. Reason: ${reason}.`,
          entityType: 'Tenant',
          entityId: existing.id,
          actorId: req.staffUser!.id,
          metadata: { from: fromMonth, to: fiscalYearEndMonth, reason },
        })
      }
    }
    return updated
  })

  // ── Apply a template to the ACTIVE company (in-app — for owners who want
  // to bootstrap a new concept after the initial signup). Binds the new brand
  // to req.staffUser.tenantId, which honours x-servd-active-tenant — never to
  // the user's primary company, or a brand picked for GSX Viva would land in
  // GS Foods.
  fastify.post(
    '/apply-template',
    { preHandler: requireAuth(...ADMIN_ONLY) },
    async (req, reply) => {
      const body = z.object({
        templateKey: z.enum(TEMPLATE_KEYS as [string, ...string[]]),
        conceptName: z.string().min(1).max(100).optional(),
        // The new brand's primary service vessel — a REQUIRED choice at brand
        // creation, no default (owner's FINAL packaging rule; same field as
        // POST /concepts): 'plate' or 'packaging' (packaging IS the vessel,
        // e.g. Stackd — a dish's Packaging section is used on every order).
        serviceVessel: z.enum(['plate', 'packaging']),
      }).parse(req.body)

      const tpl = getTemplate(body.templateKey)
      if (!tpl) return reply.status(400).send({ error: { code: 'BAD_TEMPLATE' } })

      const tenantId = req.staffUser!.tenantId
      if (!tenantId) throw new AppError('NO_ACTIVE_COMPANY', 'Pick a company before applying a template', 422)
      // A head office never has brands (D1 §6.7): 422 HEAD_OFFICE_HAS_NO_BRANDS.
      await assertTradingCompany(tenantId)

      const conceptName = body.conceptName ?? tpl.conceptName
      const conceptSlug = await uniqueSlug(conceptName, 'concept')

      const concept = await prisma.$transaction(async (tx) => {
        const c = await tx.concept.create({
          data: {
            tenantId,
            slug: conceptSlug, name: conceptName, type: tpl.conceptType, serviceVessel: body.serviceVessel,
            primaryColor: tpl.primaryColor, taxRate: tpl.taxRate,
            heroTagline: tpl.heroTagline, isActive: true, storefrontVisible: true,
          },
        })
        const stations = await Promise.all(
          tpl.stations.map((n) => tx.station.create({ data: { conceptId: c.id, name: n } })),
        )
        const stationByName = new Map(stations.map((s) => [s.name, s]))
        const cats = await Promise.all(
          tpl.categories.map((n, i) => tx.category.create({ data: { conceptId: c.id, name: n, sortOrder: i } })),
        )
        const catByName = new Map(cats.map((c) => [c.name, c]))
        for (const it of tpl.items) {
          const cat = catByName.get(it.category)
          if (!cat) continue
          const sid = it.station ? stationByName.get(it.station)?.id ?? null : null
          const m = await tx.menuItem.create({
            data: {
              conceptId: c.id, categoryId: cat.id, name: it.name, nameUrdu: it.nameUrdu ?? null,
              description: it.description ?? null, priceCents: it.priceCents, stationId: sid,
              // The recipe gate (2026-10-24): a template dish is off until its recipe is approved.
              isAvailable: false,
            },
          })
          if (it.recipe) {
            await tx.recipe.create({
              data: {
                menuItemId: m.id, servings: 1,
                laborMinutes: it.recipe.laborMinutes ?? 0,
                steps: it.recipe.steps ?? null,
                seasons: it.recipe.seasons ?? [],
                isActive: true,
              },
            })
          }
        }
        return c
      })

      // One sales account per brand (owner, 2026-10-17) — never blocks the create.
      try {
        const { ensureBrandRevenueAccount } = await import('../accounting/brandRevenueAccount.js')
        await ensureBrandRevenueAccount(concept.id)
      } catch (err) {
        req.log.error({ err, conceptId: concept.id }, '[tenants] brand sales account not created — the boot step retries')
      }
      return reply.status(201).send({ conceptId: concept.id, conceptSlug: concept.slug })
    },
  )
}
