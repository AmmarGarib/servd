// HR payroll → the books. HR payroll is the only payroll now, so it carries
// the postings the old /payroll used to make.
//
//   lock     Dr wages (by department) + employer EOBI/SESSI
//            Cr wages payable 2020 (net), salary tax 2042, EOBI 2043
//               (employee + employer), SESSI/PESSI 2044, staff loans 1350
//               (installments recovered, and typed `recovery` deductions)
//            Typed deductions HR adds (`ded:<typeKey>`, owner 2026-10-30): a
//            `deduction` type nets off the wages debit like 'other'; a
//            `recovery` type (advance / loan) credits 1350 like the installment.
//   paid     Dr wages payable / Cr the safe (cash slips) and the bank picked
//            (bank and cheque slips), on the day it was paid
//   loan     Dr staff loans / Cr the bank or the safe it was paid from — when
//            a loan gets final approval; Cr 1355 Cash advances for a staff
//            advance moved from an unsettled cash request (H3)
//   F&F      approval: the same accrual as a payslip, for the leaver's last
//            salary, OT, leave encashment, gratuity (Dr 6036) and adjustments,
//            less the loan it recovers; paid: Dr wages payable / Cr the bank
//            or the safe
//
// The accrual balances by construction: net = earnings − every deduction, and
// the wage debit is earnings less the deductions that reduce pay (absence,
// unpaid leave, lates, other), so the withheld items (EOBI employee, tax, loan)
// land on the credit side and nothing else.
//
// Statutory payables (accountant default H7, 2026-10-13): 2042 salary tax
// (s.149), 2043 EOBI, 2044 SESSI / PESSI — paid over through Accounting →
// Statutory payments (accounting/taxPayments.ts). Entries posted before this
// release credited 2090 / 2040; they are never edited, and a cancel of such an
// F&F reverses exactly those lines (reverseJournalEntry flips the original).

import type { HrRecord, Prisma } from '@prisma/client'
import { classifyPaymentTx, type ClassificationInput } from '../accounting/paymentsRegister.js'
import { monthNamed } from '../accounting/particulars.js'
import { serviceClient as prisma } from '../../lib/prisma.js'
import { AppError } from '../../lib/errors.js'
import { ACCT, postJournalEntry, reverseJournalEntry, type JournalLineInput } from '../accounting/journal.js'
import { assertTemplateAccounts } from '../../lib/chartOfAccounts.js'
import { toCents, fmtPkrCents } from '../../lib/money.js'
import { moneyAccountCode } from '../../lib/bankAccounts.js'
import { loansFor, ALL_RUN_STATUSES } from './service.js'
import { allocateLoanCents, settlementParts, settlementNet, pktToday } from './logic.js'
import { tagEntryByEmployeeTx } from '../../lib/subAccounts.js'

type Tx = Prisma.TransactionClient

export const STAFF_LOANS = ACCT.STAFF_LOANS
// Where withheld and employer statutory money waits until it is paid over —
// for payroll AND full & final, from these constants only (H7).
const SALARY_TAX_PAYABLE = ACCT.SALARY_TAX_PAYABLE      // 2042 income tax withheld (s.149)
const EOBI_PAYABLE = ACCT.EOBI_PAYABLE                  // 2043 EOBI employee + employer
const SOCIAL_SECURITY_PAYABLE = ACCT.SOCIAL_SECURITY_PAYABLE // 2044 SESSI / PESSI employer

/** Every code an entry posts to must be the template's own account in the
 *  company's chart (an operator who took 2043 for something else → 422
 *  ACCOUNT_CODE_TAKEN, and the caller's transaction — the lock, the approval —
 *  rolls back). */
async function assertLineAccounts(tx: Tx, tenantId: string, lines: JournalLineInput[]) {
  await assertTemplateAccounts(tx, tenantId, lines.map((l) => l.accountCode))
}

export const FNF_ACCRUAL = 'hr.final_settlement.accrual'
export const FNF_PAYMENT = 'hr.final_settlement.payment'

interface Line { kind: 'earning' | 'deduction' | 'employer'; code: string; amountCents: number; posting?: 'recovery' | 'deduction' }

/** Deductions that are pay not earned, rather than money withheld for someone. */
const PAY_REDUCING = new Set(['absence', 'unpaid_leave', 'late', 'other'])

/** A deduction HR added by type (code `ded:<typeKey>`, owner 2026-10-30). */
const isTyped = (l: Line) => l.kind === 'deduction' && l.code.startsWith('ded:')
/** Pay not earned: nets off the wages expense (the old 'other' line's posting) — typed `deduction` lines included. */
export const isPayReducing = (l: Line) => l.kind === 'deduction' && (PAY_REDUCING.has(l.code) || (isTyped(l) && l.posting !== 'recovery'))
/** Recovered from the employee's loans / advances: credits Staff loans 1350 — the installment and typed `recovery` lines. */
export const isLoanRecovery = (l: Line) => l.kind === 'deduction' && (l.code === 'loan' || (isTyped(l) && l.posting === 'recovery'))

/**
 * Which wages account a department's pay lands on. Unknown → front of house. `officeCode` = the company's own
 * "Wages Expense" account (companyWagesExpenseCode): office / management pay goes there instead of 6032 (owner,
 * 2026-11-04: "2343 Wages Expense — Yes", so payroll lands where finance keeps each employee's sub-account).
 */
export function wageAccountFor(department: string | null | undefined, officeCode?: string | null): string {
  const d = (department ?? '').toLowerCase()
  if (/kitchen|boh|back of house|cook|chef|culinary|bakery|pastry/.test(d)) return ACCT.WAGES_KITCHEN
  if (/rider|deliver|dispatch|driver/.test(d)) return ACCT.WAGES_RIDERS
  if (/manage|admin|finance|account|hr|human|office|marketing|procure|executive/.test(d)) return officeCode ?? ACCT.WAGES_MANAGEMENT
  return ACCT.WAGES_FOH
}

/** "Wages Expense" / "Wage Expenses (HO)" — the one name rule (the 20261023130000 sub-account migration's). */
export const WAGES_EXPENSE_NAME = /^\s*wages?\s+expenses?(\s*\(?ho\)?)?\s*$/i

/**
 * The company's own "Wages Expense" account code, when it has exactly ONE live expense account by that name (not
 * 6032 itself); else null and payroll keeps 6032. Read live — renaming / switching it off moves payroll back.
 */
export async function companyWagesExpenseCode(db: Tx | typeof prisma, tenantId: string): Promise<string | null> {
  const rows = await db.account.findMany({ where: { tenantId, type: 'expense', isActive: true }, select: { code: true, name: true } })
  const hits = rows.filter((a) => WAGES_EXPENSE_NAME.test(a.name) && a.code !== ACCT.WAGES_MANAGEMENT)
  return hits.length === 1 ? hits[0]!.code : null
}

/** Signed amounts per account (debit +, credit −) into balanced journal lines. */
function toLines(signed: Map<string, number>, memo: string): JournalLineInput[] {
  const out: JournalLineInput[] = []
  for (const [accountCode, v] of signed) {
    if (v > 0) out.push({ accountCode, type: 'debit', amountCents: v, memo })
    else if (v < 0) out.push({ accountCode, type: 'credit', amountCents: -v, memo })
  }
  return out
}

// ─── When payroll is booked (owner, 2026-11-01: "Payroll should be booked in Wages Payable when approved by CEO") ──
// The accrual is posted when the run is APPROVED (it used to be at lock; lock still posts one for a run approved
// before this rule). Reopening an approved run reverses it (dated as the original, so a closed month refuses the
// reopen); the next approval posts a new revision: source id `<runId>` first, then `<runId>@2`, `@3`… — ONE live
// accrual per run at a time. Readers find it with liveRunAccrual, never the bare `hr.payroll.accrual:<runId>`.
export const RUN_ACCRUAL = 'hr.payroll.accrual'
const revisionId = (runId: string, n: number) => (n <= 1 ? runId : `${runId}@${n}`)
/** The run id of an accrual source id (`<runId>` or `<runId>@n`). */
export const runIdOfAccrualSource = (sourceId: string) => sourceId.split('@')[0]!

/** The run's accrual revisions, oldest first, each with whether it was reversed. */
async function runAccruals(db: Tx | typeof prisma, tenantId: string, runId: string) {
  const refs = await db.journalEntry.findMany({
    where: { tenantId, OR: [{ reference: `${RUN_ACCRUAL}:${runId}` }, { reference: { startsWith: `${RUN_ACCRUAL}:${runId}@` } }] },
    select: { id: true, reference: true },
  })
  const revs = refs.map((r) => ({ id: r.id, reference: r.reference!, sourceId: r.reference!.slice(RUN_ACCRUAL.length + 1) }))
    .map((r) => ({ ...r, n: r.sourceId.includes('@') ? Number(r.sourceId.split('@')[1]) : 1 }))
    .sort((a, b) => a.n - b.n)
  const reversed = new Set((await db.journalEntry.findMany({
    where: { tenantId, reference: { in: revs.map((r) => `${RUN_ACCRUAL}.reversal:${r.sourceId}`) } },
    select: { reference: true },
  })).map((r) => r.reference!.slice(`${RUN_ACCRUAL}.reversal:`.length)))
  return revs.map((r) => ({ ...r, reversed: reversed.has(r.sourceId) }))
}

/** The run's live (not reversed) accrual, or null. */
export async function liveRunAccrual(db: Tx | typeof prisma, tenantId: string, runId: string): Promise<{ entryId: string; reference: string; sourceId: string } | null> {
  const live = (await runAccruals(db, tenantId, runId)).filter((r) => !r.reversed).pop()
  return live ? { entryId: live.id, reference: live.reference, sourceId: live.sourceId } : null
}

/** Reopen of an approved run: reverse its live accrual on the original's date (nothing live = nothing to do). */
export async function reversePayrollAccrual(tx: Tx, runId: string, postedBy: string, reason: string) {
  const run = await tx.hrPayrollRun.findUnique({ where: { id: runId }, select: { tenantId: true } })
  if (!run) throw new AppError('NOT_FOUND', 'Payroll not found', 404)
  const live = await liveRunAccrual(tx, run.tenantId, runId)
  if (!live) return null
  const orig = await tx.journalEntry.findUniqueOrThrow({ where: { id: live.entryId }, select: { entryDate: true } })
  const out = await reverseJournalEntry(run.tenantId, RUN_ACCRUAL, live.sourceId, reason, { tx, postedBy, entryDate: orig.entryDate })
  // The accrual's office wages moved to the Wages Expense account (reclassRunOfficeWagesTx) go back with it.
  const moved = await tx.journalEntry.findFirst({ where: { tenantId: run.tenantId, reference: `${WAGES_RECLASS}:${runId}` }, select: { id: true, entryDate: true } })
  const undone = moved && await tx.journalEntry.findFirst({ where: { tenantId: run.tenantId, reference: `${WAGES_RECLASS}.reversal:${runId}` }, select: { id: true } })
  if (moved && !undone) await reverseJournalEntry(run.tenantId, WAGES_RECLASS, runId, reason, { tx, postedBy, entryDate: moved.entryDate })
  return out
}

// ─── Office wages already on 6032 → the company's Wages Expense account (owner, 2026-11-04) ──────────────────
// A run approved before payroll booked office pay to the company's own "Wages Expense" account (October 2026) keeps
// its accrual; ONE entry `hr.payroll.wages_reclass:<runId>` moves exactly the office employees' 6032 share to that
// account (Dr Wages Expense / Cr 6032, dated as the accrual, else today when that month is closed), tagged per
// employee on the Wages Expense line. Once per run (the reference); reopening the run reverses it with the accrual.
export const WAGES_RECLASS = 'hr.payroll.wages_reclass'

export async function reclassRunOfficeWagesTx(tx: Tx, runId: string, postedBy: string): Promise<{ posted: boolean; reason?: string }> {
  const run = await tx.hrPayrollRun.findUnique({ where: { id: runId }, select: { tenantId: true, period: true } })
  if (!run) return { posted: false, reason: 'no run' }
  const officeCode = await companyWagesExpenseCode(tx, run.tenantId)
  if (!officeCode) return { posted: false, reason: 'no Wages Expense account' }
  if (await tx.journalEntry.findFirst({ where: { tenantId: run.tenantId, reference: `${WAGES_RECLASS}:${runId}` }, select: { id: true } })) return { posted: false, reason: 'already moved' }
  const live = await liveRunAccrual(tx, run.tenantId, runId)
  if (!live) return { posted: false, reason: 'no live accrual' }
  const entry = await tx.journalEntry.findUniqueOrThrow({ where: { id: live.entryId }, select: { entryDate: true, lines: { select: { type: true, amountCents: true, account: { select: { code: true } } } } } })
  const on6032 = entry.lines.filter((l) => l.account.code === ACCT.WAGES_MANAGEMENT && l.type === 'debit').reduce((a, l) => a + toCents(l.amountCents), 0)
  if (on6032 <= 0) return { posted: false, reason: 'nothing on 6032' }
  // Who is in it: the office employees' share as that accrual booked it (the 6032 mapping).
  const old = (await payrollRunShares(tx, runId, { officeCode: null })).accrual.get(ACCT.WAGES_MANAGEMENT)
  const byEmployee = old?.byEmployee ?? new Map<string, number>()
  const total = [...byEmployee.values()].reduce((a, v) => a + v, 0)
  if (total !== on6032) return { posted: false, reason: `6032 holds ${on6032}, the payslips say ${total} — move it by hand` }
  const memo = `Payroll ${monthNamed(run.period)} office wages → Wages Expense`
  const lines: JournalLineInput[] = [
    { accountCode: officeCode, type: 'debit', amountCents: on6032, memo },
    { accountCode: ACCT.WAGES_MANAGEMENT, type: 'credit', amountCents: on6032, memo },
  ]
  const post = (entryDate: Date) => postJournalEntry({
    tenantId: run.tenantId, sourceType: WAGES_RECLASS, sourceId: runId,
    description: `Payroll ${monthNamed(run.period)}: office wages moved from 6032 to ${officeCode} Wages Expense`,
    entryDate, postedBy, lines,
  }, { tx })
  try { await post(entry.entryDate) } catch (err) {
    if ((err as { code?: string }).code !== 'PERIOD_LOCKED') throw err
    await post(new Date())
  }
  const e = await tx.journalEntry.findFirst({ where: { tenantId: run.tenantId, reference: `${WAGES_RECLASS}:${runId}` }, select: { id: true } })
  if (!e) return { posted: false, reason: 'not posted' }
  await tagEntryByEmployeeTx(tx, run.tenantId, e.id, new Map([[officeCode, { type: 'debit' as const, byEmployee }]]))
  return { posted: true }
}

export async function postPayrollAccrual(tx: Tx, runId: string, postedBy: string) {
  const run = await tx.hrPayrollRun.findUnique({ where: { id: runId } })
  if (!run) throw new AppError('NOT_FOUND', 'Payroll not found', 404)
  // One live accrual per run: approval posts it, a later lock (or the payment of an older run) finds it.
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`payroll-accrual:${runId}`}))`
  const revs = await runAccruals(tx, run.tenantId, runId)
  const live = revs.filter((r) => !r.reversed).pop()
  if (live) return { entryId: live.id, posted: false }
  const sourceId = revisionId(runId, (revs.at(-1)?.n ?? 0) + 1)
  const slips = await tx.hrPayslip.findMany({ where: { runId }, include: { employee: { select: { departmentId: true } } } })
  const deptIds = Array.from(new Set(slips.map((s) => s.employee.departmentId).filter(Boolean) as string[]))
  const depts = await tx.department.findMany({ where: { id: { in: deptIds } }, select: { id: true, name: true } })
  const deptName = new Map(depts.map((d) => [d.id, d.name]))
  const officeCode = await companyWagesExpenseCode(tx, run.tenantId)

  const signed = new Map<string, number>()
  const add = (code: string, v: number) => signed.set(code, (signed.get(code) ?? 0) + v)
  for (const s of slips) {
    const lines = s.lines as unknown as Line[]
    const sum = (f: (l: Line) => boolean) => lines.filter(f).reduce((a, l) => a + l.amountCents, 0)
    const wages = wageAccountFor(s.employee.departmentId ? deptName.get(s.employee.departmentId) : null, officeCode)
    const earned = sum((l) => l.kind === 'earning') - sum(isPayReducing)
    const employer = sum((l) => l.kind === 'employer')
    const eobiEmployer = sum((l) => l.kind === 'employer' && l.code === 'eobi_employer')
    add(wages, earned + employer)
    add(EOBI_PAYABLE, -(sum((l) => l.code === 'eobi_employee') + eobiEmployer))
    // Every other employer contribution a payslip carries is SESSI / PESSI.
    add(SOCIAL_SECURITY_PAYABLE, -(employer - eobiEmployer))
    add(SALARY_TAX_PAYABLE, -sum((l) => l.code === 'tax'))
    add(STAFF_LOANS, -sum(isLoanRecovery))
    add(ACCT.WAGES_PAYABLE, -s.netCents)
  }
  const drift = Array.from(signed.values()).reduce((a, v) => a + v, 0)
  if (drift !== 0) {
    // A payslip whose net is not earnings less deductions. Refuse rather than
    // post an entry that does not balance.
    throw new AppError('PAYROLL_UNBALANCED', `Payroll ${run.period} does not balance by ${drift} paisa — recalculate it`, 409)
  }
  const [y, m] = run.period.split('-').map(Number) as [number, number]
  const lines = toLines(signed, `Payroll ${monthNamed(run.period)}`)
  if (lines.length < 2) return null // nothing to post (an empty month)
  await assertLineAccounts(tx, run.tenantId, lines)
  const res = await postJournalEntry({
    tenantId: run.tenantId,
    sourceType: RUN_ACCRUAL,
    sourceId,
    description: `Payroll ${monthNamed(run.period)}`,
    entryDate: new Date(Date.UTC(y, m, 0)),
    postedBy,
    lines,
  }, { tx })
  // Per-employee wages sub-ledger (2026-10-23), in the posting's transaction.
  await tagPayrollRunTx(tx, run.id)
  return res
}

// ─── Per-employee sub-ledger (owner, 2026-10-23) ─────────────────────────────
//
// "in Wages there should be option to add subaccount in name of employees to
// keep wages records in the name of employees". Every payroll and full & final
// posting tags, per employee (lib/subAccounts.ts — never changing a line):
//   accrual  the wages expense line(s) 6030 / 6031 / 6032 / 6035 (earned pay +
//            employer EOBI / SESSI, as posted), 6036 gratuity (F&F), the
//            2020 wages-payable credit (net pay) and the 1350 staff-loan
//            recovery;
//   payment  the 2020 wages-payable debit (net pay).
// The withheld statutory lines (2042 / 2043 / 2044) stay untagged (paid over as
// a whole). A line is tagged only when the employees' figures add up EXACTLY
// to it; otherwise it is left alone and reported (`mismatched`).

type Shares = Map<string, { type: 'debit' | 'credit'; byEmployee: Map<string, number> }>
function share(m: Shares, code: string, type: 'debit' | 'credit', emp: string, cents: number) {
  const cur = m.get(code) ?? { type, byEmployee: new Map<string, number>() }
  cur.byEmployee.set(emp, (cur.byEmployee.get(emp) ?? 0) + cents)
  m.set(code, cur)
}

/** What each employee is in a payroll run's accrual and payment, per account code. */
export async function payrollRunShares(tx: Tx, runId: string, opts: { officeCode?: string | null } = {}): Promise<{ accrual: Shares; payment: Shares }> {
  const slips = await tx.hrPayslip.findMany({ where: { runId }, include: { employee: { select: { departmentId: true } } } })
  const officeCode = opts.officeCode !== undefined ? opts.officeCode
    : await tx.hrPayrollRun.findUnique({ where: { id: runId }, select: { tenantId: true } }).then((r) => (r ? companyWagesExpenseCode(tx, r.tenantId) : null))
  const deptIds = Array.from(new Set(slips.map((s) => s.employee.departmentId).filter(Boolean) as string[]))
  const depts = deptIds.length ? await tx.department.findMany({ where: { id: { in: deptIds } }, select: { id: true, name: true } }) : []
  const deptName = new Map(depts.map((d) => [d.id, d.name]))
  const accrual: Shares = new Map()
  const payment: Shares = new Map()
  for (const s of slips) {
    const lines = s.lines as unknown as Line[]
    const sum = (f: (l: Line) => boolean) => lines.filter(f).reduce((a, l) => a + l.amountCents, 0)
    const wages = wageAccountFor(s.employee.departmentId ? deptName.get(s.employee.departmentId) : null, officeCode)
    const earned = sum((l) => l.kind === 'earning') - sum(isPayReducing)
    share(accrual, wages, 'debit', s.employeeId, earned + sum((l) => l.kind === 'employer'))
    share(accrual, ACCT.WAGES_PAYABLE, 'credit', s.employeeId, s.netCents)
    share(accrual, STAFF_LOANS, 'credit', s.employeeId, sum(isLoanRecovery))
    share(payment, ACCT.WAGES_PAYABLE, 'debit', s.employeeId, s.netCents)
  }
  return { accrual, payment }
}

/** Tag a payroll run's accrual and payment entries (and mirror onto their reversals). Idempotent. */
export async function tagPayrollRunTx(tx: Tx, runId: string): Promise<{ mismatched: string[] }> {
  const run = await tx.hrPayrollRun.findUnique({ where: { id: runId }, select: { tenantId: true } })
  if (!run) return { mismatched: [] }
  const live = await liveRunAccrual(tx, run.tenantId, runId)
  // Tag by the mapping the accrual really booked: a run accrued before office pay went to the Wages Expense account
  // keeps its office wages on 6032 (their move, reclassRunOfficeWagesTx, carries its own tags).
  const officeCode = await companyWagesExpenseCode(tx, run.tenantId)
  const bookedOffice = officeCode && live
    ? await tx.journalLine.count({ where: { journalEntryId: live.entryId, account: { code: officeCode } } }).then((n) => (n > 0 ? officeCode : null))
    : officeCode
  const { accrual, payment } = await payrollRunShares(tx, runId, { officeCode: bookedOffice })
  return tagSourceEntriesTx(tx, run.tenantId, [[live?.reference ?? `${RUN_ACCRUAL}:${runId}`, accrual], [`hr.payroll.payment:${runId}`, payment]])
}

const SETTLEMENT_TAG_CODES: readonly string[] = [ACCT.WAGES_KITCHEN, ACCT.WAGES_FOH, ACCT.WAGES_MANAGEMENT, ACCT.WAGES_RIDERS, ACCT.GRATUITY, ACCT.WAGES_PAYABLE, STAFF_LOANS]

/** A full & final names one employee: each of its wage / gratuity / 2020 / 1350 lines is that employee's. Idempotent. */
export async function tagSettlementTx(tx: Tx, recId: string): Promise<{ mismatched: string[] }> {
  const rec = await tx.hrRecord.findUnique({ where: { id: recId }, select: { tenantId: true, employeeId: true } })
  if (!rec?.employeeId) return { mismatched: [] }
  const entries: Array<[string, Shares]> = []
  const officeCode = await companyWagesExpenseCode(tx, rec.tenantId)
  const codes = officeCode ? [...SETTLEMENT_TAG_CODES, officeCode] : SETTLEMENT_TAG_CODES
  const payRefs = (await tx.journalEntry.findMany({ where: { tenantId: rec.tenantId, reference: { startsWith: `${FNF_PAYMENT}:${recId}` } }, select: { reference: true } }))
    .map((e) => e.reference).filter((r): r is string => !!r)
  for (const ref of [`${FNF_ACCRUAL}:${recId}`, ...payRefs]) {
    const e = await tx.journalEntry.findFirst({ where: { tenantId: rec.tenantId, reference: ref }, select: { lines: { select: { type: true, amountCents: true, account: { select: { code: true } } } } } })
    if (!e) continue
    const m: Shares = new Map()
    for (const l of e.lines) if (codes.includes(l.account.code)) share(m, l.account.code, l.type, rec.employeeId, toCents(l.amountCents))
    entries.push([ref, m])
  }
  return tagSourceEntriesTx(tx, rec.tenantId, entries)
}

async function tagSourceEntriesTx(tx: Tx, tenantId: string, entries: Array<[string, Shares]>): Promise<{ mismatched: string[] }> {
  const { mirrorAllocationsTx } = await import('../../lib/subAccounts.js')
  const mismatched: string[] = []
  for (const [reference, shares] of entries) {
    const e = await tx.journalEntry.findFirst({ where: { tenantId, reference }, select: { id: true } })
    if (!e) continue
    const r = await tagEntryByEmployeeTx(tx, tenantId, e.id, shares)
    mismatched.push(...r.mismatched.map((c) => `${reference}#${c}`))
    // A reversal already on the books (a reopened run, a cancelled settlement) carries the same tags.
    const at = reference.indexOf(':')
    const rev = await tx.journalEntry.findFirst({ where: { tenantId, reference: `${reference.slice(0, at)}.reversal:${reference.slice(at + 1)}` }, select: { id: true } })
    if (rev) await mirrorAllocationsTx(tx, e.id, rev.id)
  }
  return { mismatched }
}

/** What an accrual entry credited to Wages Payable (2020), net of any debit
 *  to it, or null when nothing was posted under that reference. */
async function accruedWagesPayable(tx: Tx, tenantId: string, reference: string): Promise<number | null> {
  const entry = await tx.journalEntry.findFirst({ where: { tenantId, reference }, select: { id: true } })
  if (!entry) return null
  const lines = await tx.journalLine.findMany({
    where: { journalEntryId: entry.id, account: { code: ACCT.WAGES_PAYABLE } },
    select: { type: true, amountCents: true },
  })
  return lines.reduce((a, l) => {
    const amt = toCents(l.amountCents)
    return a + (l.type === 'credit' ? amt : -amt)
  }, 0)
}

/** How a payroll was paid. `split` (the default): cash slips from the safe
 *  (or the POS drawer), bank and cheque slips from the bank named — or the
 *  company's only bank. `all` is the old one-source call ({from}) kept for
 *  existing clients: the whole run from the bank or the safe. */
export type PayrollPayFrom =
  | { mode: 'split'; bankAccountId?: string | null; cashCode?: '1010' }
  | { mode: 'all'; method: 'bank' | 'cash'; bankAccountId?: string | null }

const isCashPaid = (method: unknown) => method === 'cash'

/**
 * `takenOver` (owner, 2026-12-03: a cost split's share of the wages was moved to the other company's Wages Payable by
 * a settlement "through an account", and that company paid those staff from its own bank): the part of this run's
 * Wages Payable this company does NOT pay. It comes off the bank part — the payment entry debits 2020 and credits the
 * bank for the rest only — and is kept on the run (`totals.payment.takenOver`). Never more than the bank part.
 */
export async function postPayrollPayment(runId: string, paidBy: string, from: PayrollPayFrom, paidOn: Date = pktToday(), classification: ClassificationInput | null = null, takenOver: { cents: number; note: string } | null = null) {
  return prisma.$transaction(async (tx) => {
    // The payment date is the run's paid date: the entry lands in the month
    // the money actually left (a payment recorded late is dated when it was
    // paid, and the period lock applies to that day).
    const n = await tx.hrPayrollRun.updateMany({ where: { id: runId, status: 'locked', paidAt: null }, data: { paidAt: paidOn } })
    if (n.count === 0) throw new AppError('NOT_PAYABLE', 'Only a locked payroll that has not been paid can be marked paid', 409)
    const run = await tx.hrPayrollRun.findUniqueOrThrow({ where: { id: runId } })
    // Pay exactly what the lock accrued to Wages Payable — never a separate
    // sum. Summing only the positive nets paid PKR 5,000 more than was accrued
    // when one payslip was negative, and left 2020 in debit (audit PPL-07).
    let reference = (await liveRunAccrual(tx, run.tenantId, run.id))?.reference ?? `${RUN_ACCRUAL}:${run.id}`
    let net = await accruedWagesPayable(tx, run.tenantId, reference)
    if (net == null) {
      // Locked before locking posted the accrual (before 2026-09-24): book it
      // now, in this transaction, so the payment clears a real liability
      // instead of marking the run paid with nothing reaching the ledger
      // (audit HR-R6). An empty month posts nothing and pays nothing.
      await postPayrollAccrual(tx, run.id, paidBy)
      reference = (await liveRunAccrual(tx, run.tenantId, run.id))?.reference ?? reference
      net = (await accruedWagesPayable(tx, run.tenantId, reference)) ?? 0
    }
    if (net < 0) throw new AppError('PAYROLL_UNBALANCED', `Payroll ${run.period} accrued a negative wages payable — reopen and recalculate it`, 409)

    // Who was paid how: the method snapshotted when the month was calculated,
    // else (a run calculated before that was kept) the employee's method now.
    const slips = await tx.hrPayslip.findMany({ where: { runId }, select: { netCents: true, inputs: true, employee: { select: { paymentMethod: true } } } })
    let cashCents = 0, cashStaff = 0, bankStaff = 0
    if (from.mode === 'all') {
      // The old one-source call: the whole accrual from one place.
      if (from.method === 'cash') { cashCents = net; cashStaff = slips.length } else bankStaff = slips.length
    } else {
      for (const sl of slips) {
        const snap = ((sl.inputs ?? {}) as Record<string, unknown>)['paymentMethod']
        const method = typeof snap === 'string' ? snap : sl.employee.paymentMethod
        if (isCashPaid(method)) { cashCents += Math.max(0, sl.netCents); cashStaff++ } else bankStaff++
      }
    }
    // The bank takes the rest of the accrual, so the two always add up to it.
    const overCents = takenOver?.cents ?? 0
    const bankCents = net - cashCents - overCents
    if (overCents > 0 && bankCents < 0) throw new AppError('TAKEN_OVER_TOO_MUCH', `Another company cannot have paid more than this payroll's bank part (${fmtPkrCents(net - cashCents)})`, 422)
    if (bankCents < 0) throw new AppError('PAYROLL_UNBALANCED', `Payroll ${run.period}: the cash payslips come to more than was accrued — reopen and recalculate it`, 409)

    if (from.mode === 'all' && from.method === 'cash' && from.bankAccountId) {
      throw new AppError('BANK_ACCOUNT_ON_CASH', 'A cash payment does not use a bank account', 422)
    }
    const cashCode = from.mode === 'split' ? (from.cashCode ?? ACCT.CASH_ON_HAND) : ACCT.CASH_ON_HAND
    // The bank is resolved when it is used — or named (a named bank of another
    // company is refused even when nobody is paid by bank).
    const bank = bankCents > 0 || from.bankAccountId
      ? await moneyAccountCode(tx, run.tenantId, { method: 'bank', bankAccountId: from.bankAccountId ?? null })
      : null

    let entryId: string | null = null
    const payNet = net - overCents
    if (payNet > 0) {
      const lines: JournalLineInput[] = [{ accountCode: ACCT.WAGES_PAYABLE, type: 'debit', amountCents: payNet, memo: 'Wages paid (net)' }]
      if (bank && bank.code === cashCode) {
        lines.push({ accountCode: cashCode, type: 'credit', amountCents: payNet, memo: `Paid to ${cashStaff + bankStaff} staff` })
      } else {
        if (cashCents > 0) lines.push({ accountCode: cashCode, type: 'credit', amountCents: cashCents, memo: `Paid in cash — ${cashStaff} staff` })
        if (bankCents > 0) lines.push({ accountCode: bank!.code, type: 'credit', amountCents: bankCents, memo: `Bank transfer to staff — ${bankStaff} staff` })
      }
      const res = await postJournalEntry({
        tenantId: run.tenantId,
        sourceType: 'hr.payroll.payment',
        sourceId: run.id,
        description: `Payroll ${monthNamed(run.period)} paid`,
        entryDate: paidOn,
        postedBy: paidBy,
        lines,
      }, { tx })
      entryId = res.entryId
      // Internal payment classification (2026-10-20): a label on the entry, same transaction.
      await classifyPaymentTx(tx, { journalEntryId: entryId, input: classification, setById: paidBy })
      // Per-employee wages sub-ledger (2026-10-23).
      await tagPayrollRunTx(tx, run.id)
    }
    // What was paid from where, for the payroll screen.
    const payment = {
      paidOn: paidOn.toISOString(), entryId,
      bank: { code: bank?.code ?? null, bankAccountId: bank?.bankAccountId ?? null, cents: bankCents, staff: bankStaff },
      cash: { code: cashCode, cents: cashCents, staff: cashStaff },
      ...(overCents > 0 && { takenOver: { cents: overCents, note: takenOver!.note } }),
    }
    return tx.hrPayrollRun.update({
      where: { id: run.id },
      data: { totals: { ...((run.totals ?? {}) as Record<string, unknown>), payment } as Prisma.InputJsonValue },
    })
  })
}

/**
 * Where a loan is paid out from: the loan's own "Paid from" (bank | cash) and
 * bank account, else the way the employee is paid — cash staff from the safe,
 * bank and cheque staff from the bank (the company's only bank, or 422 when it
 * has several and none was named).
 *
 * A staff advance moved from an unsettled cash request (paidFrom
 * 'cash_request', legacy rows only — see advanceLoan.ts;
 * the loan form's choices are bank | cash) paid nothing out today: the money
 * left the petty-cash box when the request was paid, and has waited on 1355
 * Cash advances since. The loan takes it over: Cr 1355.
 */
async function loanPayingAccount(tx: Tx, rec: HrRecord): Promise<{ method: 'bank' | 'cash' | 'cash_request'; code: string; bankAccountId: string | null }> {
  const d = (rec.data ?? {}) as Record<string, unknown>
  if (d['paidFrom'] === 'cash_request') return { method: 'cash_request', code: ACCT.CASH_ADVANCES, bankAccountId: null }
  const named = typeof d['bankAccount'] === 'string' && d['bankAccount'] ? d['bankAccount'] : null
  let method: 'bank' | 'cash'
  if (d['paidFrom'] === 'bank' || d['paidFrom'] === 'cash') method = d['paidFrom']
  else if (named) method = 'bank'   // a bank picked (e.g. by the approver) says where it came from
  else {
    const emp = rec.employeeId ? await tx.hrEmployee.findFirst({ where: { id: rec.employeeId, tenantId: rec.tenantId }, select: { paymentMethod: true } }) : null
    method = emp?.paymentMethod === 'cash' ? 'cash' : 'bank'
  }
  if (method === 'cash' && named) {
    throw new AppError('BANK_ACCOUNT_ON_CASH', 'This loan says it is paid in cash but names a bank account — pick one', 422)
  }
  const bankAccountId = method === 'bank' ? named : null
  const pay = await moneyAccountCode(tx, rec.tenantId, { method, bankAccountId })
  return { method, ...pay }
}

/** A loan paid out to an employee on final approval. The cancel reversal
 *  (reverseJournalEntry) flips these lines, so it credits back the same place. */
export async function postLoanDisbursement(tx: Tx, rec: HrRecord, postedBy: string) {
  const amount = rec.amountCents ?? 0
  if (amount <= 0) return null
  const pay = await loanPayingAccount(tx, rec)
  const fromCashRequest = pay.method === 'cash_request'
  const lines: JournalLineInput[] = [
    { accountCode: STAFF_LOANS, type: 'debit', amountCents: amount, memo: fromCashRequest ? 'Staff advance' : 'Staff loan' },
    {
      accountCode: pay.code, type: 'credit', amountCents: amount,
      memo: fromCashRequest ? 'Moved from an unsettled cash request' : pay.method === 'cash' ? 'Paid to employee in cash' : 'Paid to employee by bank',
    },
  ]
  if (fromCashRequest) await assertLineAccounts(tx, rec.tenantId, lines)
  const res = await postJournalEntry({
    tenantId: rec.tenantId,
    sourceType: 'hr.loan.disbursement',
    sourceId: rec.id,
    description: fromCashRequest ? 'Unsettled cash request moved to a staff advance' : 'Staff loan / advance paid out',
    postedBy,
    lines,
  }, { tx })
  const cur = await tx.hrRecord.findUniqueOrThrow({ where: { id: rec.id }, select: { data: true } })
  await tx.hrRecord.update({
    where: { id: rec.id },
    data: { data: { ...((cur.data ?? {}) as Record<string, unknown>), _paidFrom: { method: pay.method, code: pay.code, bankAccountId: pay.bankAccountId } } as Prisma.InputJsonValue },
  })
  return res
}

// ─── Full & final ───────────────────────────────────────────────────────────

/** One full & final's money work at a time, for the rest of the transaction:
 *  approval, payment, cancel and the backfill never interleave on it. */
export async function lockSettlement(tx: Tx, id: string): Promise<void> {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`hr.final_settlement:${id}`}))`
}

/**
 * Book an approved full & final (finance gaps #2). Dated `entryDate` — the
 * approval day in Karachi by default — so a last working day in a month whose
 * books are closed does not block it; a closed approval day is 422
 * PERIOD_LOCKED from postJournalEntry and nothing is saved.
 *
 *   Dr wages (the leaver's department)  salary + OT + leave encashment
 *                                       + other adjustments − deductions
 *                                       + employer EOBI / SESSI
 *   Dr Gratuity 6036                    gratuity at exit (H6)
 *   Cr EOBI payable 2043                EOBI employee + employer
 *   Cr SESSI / PESSI payable 2044       employer SESSI
 *   Cr Salary tax payable 2042          income tax withheld
 *   Cr Staff loans 1350                 the loan recovered — never more than
 *                                       the employee still owes
 *   Cr Wages payable 2020               the net paid to the leaver (gratuity
 *                                       included)
 *
 * The same accounts and netting as a payslip's accrual. The loan split is
 * written to the record (data._loans) so the loan register (loansFor) and
 * 1350 agree. Idempotent: an entry already posted is returned as it is.
 */
export async function postFinalSettlementAccrual(tx: Tx, rec: HrRecord, postedBy: string, opts: { entryDate?: Date } = {}) {
  await lockSettlement(tx, rec.id)
  const existing = await tx.journalEntry.findFirst({ where: { tenantId: rec.tenantId, reference: `${FNF_ACCRUAL}:${rec.id}` }, select: { id: true } })
  if (existing) return { entryId: existing.id, posted: false }
  if (!rec.employeeId) throw new AppError('NO_EMPLOYEE', 'This settlement names no employee', 422)
  // One booked settlement per leaver (the backfill can meet an old duplicate):
  // serialised per employee, refused when another one is on the books and not
  // reversed. A cancelled one's reversal is posted under
  // '<FNF_ACCRUAL>.reversal:<id>' (journal references are always
  // sourceType:sourceId), so a replacement after a cancel books normally.
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`hr.fnf.emp:${rec.tenantId}:${rec.employeeId}`}::text))`
  const siblings = await tx.hrRecord.findMany({
    where: { tenantId: rec.tenantId, employeeId: rec.employeeId, section: 'final_settlement', id: { not: rec.id } },
    select: { id: true },
  })
  if (siblings.length) {
    const refs = await tx.journalEntry.findMany({
      where: {
        tenantId: rec.tenantId,
        reference: { in: siblings.flatMap((x) => [`${FNF_ACCRUAL}:${x.id}`, `${FNF_ACCRUAL}.reversal:${x.id}`]) },
      },
      select: { reference: true },
    })
    const have = new Set(refs.map((r) => r.reference))
    const stillBooked = siblings.some((x) => have.has(`${FNF_ACCRUAL}:${x.id}`) && !have.has(`${FNF_ACCRUAL}.reversal:${x.id}`))
    if (stillBooked) {
      throw new AppError('FNF_ALREADY_APPROVED', 'Another full & final settlement of this employee is already on the books — cancel that one first if it is wrong', 409)
    }
  }
  const emp = await tx.hrEmployee.findFirst({ where: { id: rec.employeeId, tenantId: rec.tenantId }, select: { fullName: true, employeeCode: true, departmentId: true } })
  if (!emp) throw new AppError('NO_EMPLOYEE', 'This settlement\'s employee is not in its company', 422)

  const p = settlementParts(rec.data)
  const net = settlementNet(p)
  if (rec.amountCents != null && rec.amountCents !== net) {
    throw new AppError('FNF_UNBALANCED', `The settlement's figures come to ${fmtPkrCents(net)}, not the ${fmtPkrCents(rec.amountCents)} saved as its net — recalculate it`, 409)
  }
  if (net < 0) {
    throw new AppError('FNF_NEGATIVE', `${emp.fullName} would owe ${fmtPkrCents(-net)} — lower the loan recovery (what is not recovered stays on Staff loans) or the deductions`, 422)
  }
  const negative = (['salaryPayable', 'otPayable', 'leaveEncashment', 'gratuity', 'deductions', 'loanRecovery', 'incomeTax', 'eobiEmployee', 'eobiEmployer', 'sessiEmployer'] as const).filter((k) => p[k] < 0)
  if (negative.length) throw new AppError('NEGATIVE_AMOUNT', `${negative.join(', ')} cannot be negative`, 422)

  // The loan recovered, split oldest first and never past what each loan
  // still owes after payroll and any other settlement.
  let loans: Array<{ loanId: string; cents: number }> = []
  if (p.loanRecovery > 0) {
    const open = await loansFor(rec.tenantId, rec.employeeId, { runStatuses: ALL_RUN_STATUSES, exceptSettlementId: rec.id })
    const split = allocateLoanCents(open.map((l) => ({ loanId: l.id, outstandingCents: l.outstandingCents })), p.loanRecovery)
    if (!split) {
      const owed = open.reduce((a, l) => a + l.outstandingCents, 0)
      throw new AppError('LOAN_OVER_OUTSTANDING', owed > 0
        ? `The loan recovery is more than the ${fmtPkrCents(owed)} ${emp.fullName} still owes`
        : `${emp.fullName} has no loan outstanding to recover`, 422)
    }
    loans = split
  }

  const dept = emp.departmentId ? await tx.department.findUnique({ where: { id: emp.departmentId }, select: { name: true } }) : null
  const signed = new Map<string, number>()
  const add = (code: string, v: number) => signed.set(code, (signed.get(code) ?? 0) + v)
  add(wageAccountFor(dept?.name, await companyWagesExpenseCode(tx, rec.tenantId)), p.salaryPayable + p.otPayable + p.leaveEncashment + p.otherAdjustments - p.deductions + p.eobiEmployer + p.sessiEmployer)
  add(ACCT.GRATUITY, p.gratuity)
  add(EOBI_PAYABLE, -(p.eobiEmployee + p.eobiEmployer))
  add(SOCIAL_SECURITY_PAYABLE, -p.sessiEmployer)
  add(SALARY_TAX_PAYABLE, -p.incomeTax)
  add(STAFF_LOANS, -p.loanRecovery)
  add(ACCT.WAGES_PAYABLE, -net)
  const drift = Array.from(signed.values()).reduce((a, v) => a + v, 0)
  if (drift !== 0) throw new AppError('FNF_UNBALANCED', `The settlement does not balance by ${drift} paisa — recalculate it`, 409)

  const lines = toLines(signed, `Full & final ${emp.employeeCode}`)
  if (lines.length >= 2) await assertLineAccounts(tx, rec.tenantId, lines)
  const res = lines.length < 2 ? null : await postJournalEntry({
    tenantId: rec.tenantId,
    sourceType: FNF_ACCRUAL,
    sourceId: rec.id,
    description: `Full & final settlement — ${emp.fullName} (${emp.employeeCode})`,
    entryDate: opts.entryDate ?? pktToday(),
    postedBy,
    lines,
  }, { tx })
  if (res) await tagSettlementTx(tx, rec.id)
  const cur = await tx.hrRecord.findUniqueOrThrow({ where: { id: rec.id }, select: { data: true } })
  await tx.hrRecord.update({
    where: { id: rec.id },
    data: { data: { ...((cur.data ?? {}) as Record<string, unknown>), _loans: loans } as Prisma.InputJsonValue },
  })
  return res
}

/**
 * The leaver is paid: Dr Wages payable 2020 (exactly what the accrual put
 * there) / Cr the bank named — or the company's only bank — or the safe,
 * dated the day it was paid (the period lock applies to that day). A
 * settlement approved before it was booked is booked first, in the same
 * transaction. Paying twice is refused (409); one entry ever.
 */
export async function postFinalSettlementPayment(
  recId: string, paidBy: string,
  opts: { cash: boolean; bankAccountId?: string | null; paidOn: Date; dateKey?: string | null; classification?: ClassificationInput | null },
) {
  return prisma.$transaction(async (tx) => {
    await lockSettlement(tx, recId)
    let rec = await tx.hrRecord.findUnique({ where: { id: recId } })
    if (!rec || rec.section !== 'final_settlement') throw new AppError('NOT_FOUND', 'Full & final settlement not found', 404)
    if (rec.status !== 'approved') throw new AppError('NOT_APPROVED', 'Only an approved settlement can be paid', 409)
    if (((rec.data ?? {}) as Record<string, unknown>)['_paidAt']) throw new AppError('ALREADY_PAID', 'This settlement has already been paid', 409)
    const pay = await moneyAccountCode(tx, rec.tenantId, { method: opts.cash ? 'cash' : 'bank', bankAccountId: opts.bankAccountId ?? null })

    const reference = `${FNF_ACCRUAL}:${rec.id}`
    if (!(await tx.journalEntry.findFirst({ where: { tenantId: rec.tenantId, reference }, select: { id: true } }))) {
      await postFinalSettlementAccrual(tx, rec, paidBy)
      rec = await tx.hrRecord.findUniqueOrThrow({ where: { id: recId } })
    }
    const net = (await accruedWagesPayable(tx, rec.tenantId, reference)) ?? 0
    if (net < 0) throw new AppError('FNF_UNBALANCED', 'This settlement accrued a negative wages payable', 409)
    let entryId: string | null = null
    if (net > 0) {
      // A settlement whose payment was undone (undoFinalSettlementPayment) is paid again as revision `<id>@n`.
      const before = await tx.journalEntry.count({ where: { tenantId: rec.tenantId, reference: { startsWith: `${FNF_PAYMENT}:${rec.id}` } } })
      const res = await postJournalEntry({
        tenantId: rec.tenantId,
        sourceType: FNF_PAYMENT,
        sourceId: before > 0 ? `${rec.id}@${before + 1}` : rec.id,
        description: 'Full & final settlement paid',
        entryDate: opts.paidOn,
        postedBy: paidBy,
        lines: [
          { accountCode: ACCT.WAGES_PAYABLE, type: 'debit', amountCents: net, memo: 'Full & final paid (net)' },
          { accountCode: pay.code, type: 'credit', amountCents: net, memo: opts.cash ? 'Paid in cash' : 'Paid by bank' },
        ],
      }, { tx })
      entryId = res.entryId
      await classifyPaymentTx(tx, { journalEntryId: entryId, input: opts.classification ?? null, setById: paidBy })
      await tagSettlementTx(tx, rec.id)
    }
    const d = (rec.data ?? {}) as Record<string, unknown>
    return tx.hrRecord.update({
      where: { id: rec.id },
      data: {
        effectiveDate: opts.paidOn,
        data: {
          ...d,
          ...(opts.dateKey && { [opts.dateKey]: opts.paidOn.toISOString() }),
          _paidAt: new Date().toISOString(), _paidOn: opts.paidOn.toISOString(), _paidBy: paidBy, _paidCents: net,
          _paidFrom: { method: opts.cash ? 'cash' : 'bank', code: pay.code, bankAccountId: pay.bankAccountId },
          _paymentEntryId: entryId,
        } as Prisma.InputJsonValue,
      },
    })
  })
}

/**
 * Undo "Mark paid" on a full & final (owner, 2026-12-03: one marked paid in servd had been paid months before —
 * "it posted entry, how to void?"). The payment entry (Dr 2020 / Cr bank or cash) is reversed on ITS OWN date
 * (closed books: the ledger's own rule refuses), the settlement goes back to approved-and-unpaid and keeps the undo in
 * `_payUndone`. The accrual (what is owed) is untouched. Paying again posts revision `<id>@n`. 409 NOT_PAID.
 */
export async function undoFinalSettlementPayment(recId: string, actorId: string, reason: string) {
  return prisma.$transaction(async (tx) => {
    await lockSettlement(tx, recId)
    const rec = await tx.hrRecord.findUnique({ where: { id: recId } })
    if (!rec || rec.section !== 'final_settlement') throw new AppError('NOT_FOUND', 'Full & final settlement not found', 404)
    const d = { ...((rec.data ?? {}) as Record<string, unknown>) }
    if (!d['_paidAt']) throw new AppError('NOT_PAID', 'This settlement is not marked paid', 409)
    const entryId = typeof d['_paymentEntryId'] === 'string' ? d['_paymentEntryId'] : null
    const entry = entryId
      ? await tx.journalEntry.findFirst({ where: { id: entryId, tenantId: rec.tenantId }, select: { reference: true, entryDate: true } })
      : await tx.journalEntry.findFirst({ where: { tenantId: rec.tenantId, reference: { startsWith: `${FNF_PAYMENT}:${rec.id}` } }, orderBy: { createdAt: 'desc' }, select: { reference: true, entryDate: true } })
    let reversalEntryId: string | null = null
    if (entry?.reference?.startsWith(`${FNF_PAYMENT}:`)) {
      const res = await reverseJournalEntry(rec.tenantId, FNF_PAYMENT, entry.reference.slice(FNF_PAYMENT.length + 1), reason, { tx, postedBy: actorId, entryDate: entry.entryDate })
      reversalEntryId = res.entryId
    }
    const undone = Array.isArray(d['_payUndone']) ? [...(d['_payUndone'] as unknown[])] : []
    undone.push({ at: new Date().toISOString(), by: actorId, reason, paidOn: d['_paidOn'] ?? null, paidCents: d['_paidCents'] ?? null, paidFrom: d['_paidFrom'] ?? null, entryId, reversalEntryId })
    for (const k of ['_paidAt', '_paidOn', '_paidBy', '_paidCents', '_paidFrom', '_paymentEntryId']) delete d[k]
    d['_payUndone'] = undone
    return tx.hrRecord.update({ where: { id: rec.id }, data: { data: d as Prisma.InputJsonValue } })
  })
}
