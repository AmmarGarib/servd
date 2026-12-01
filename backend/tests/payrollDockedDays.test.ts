// Payroll: which days are docked, and why (owner, 2026-12-01: "It's deducting salary on approved leaves").
//   - a day covered by an APPROVED leave is never docked (paid leave), an unpaid leave type is docked as unpaid leave;
//   - a day covered by a leave still WAITING for approval is docked, flagged `leaveWaiting`, and the payslip warns;
//   - every docked day is listed with its reason; the counts equal the list;
//   - company separation: another company's leave never covers this company's employee.
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest'
import { serviceClient as prisma } from '../src/lib/prisma.js'
import { mergeSettings } from '../src/modules/hr/logic.js'
import { attendanceWithin, getSettings, leaveWaitingWarnings, saveSettings } from '../src/modules/hr/service.js'

const stamp = Date.now()
const D = (s: string) => new Date(`${s}T00:00:00.000Z`)
const nov = (n: number) => `2026-11-${String(n).padStart(2, '0')}`
let A: string, B: string, emp: string
const rec = (tenantId: string, section: string, employeeId: string | null, extra: Record<string, unknown>) =>
  prisma.hrRecord.create({ data: { tenantId, section, formVersion: 0, employeeId, status: 'approved', data: {}, ...extra } as never })

beforeAll(async () => {
  vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-12-01T07:00:00.000Z'), shouldAdvanceTime: true })
  A = (await prisma.tenant.create({ data: { name: `DD A ${stamp}`, slug: `dd-a-${stamp}` } })).id
  B = (await prisma.tenant.create({ data: { name: `DD B ${stamp}`, slug: `dd-b-${stamp}` } })).id
  // The company default rota: 11:00–19:00, Monday off; no check-in on a working day is absent from 1 Oct.
  for (const t of [A, B]) await saveSettings(t, mergeSettings({}))
  emp = (await prisma.hrEmployee.create({ data: { tenantId: A, employeeCode: `DD-${stamp}`, fullName: 'Docked Days', grossSalaryCents: 9_000_000, joiningDate: D('2025-01-01') } })).id
  const paid = (await rec(A, 'leave_type', null, { quantity: 20, category: 'paid', data: { name: 'Casual' } })).id
  const unpaid = (await rec(A, 'leave_type', null, { quantity: 0, category: 'unpaid', data: { name: 'Unpaid' } })).id
  // Present every working day of November except the days below.
  const skip = new Set([3, 4, 5, 10, 11, 12, 17, 18, 24])
  for (let d = 1; d <= 30; d++) {
    if (skip.has(d) || D(nov(d)).getUTCDay() === 1) continue
    await rec(A, 'attendance', emp, { startDate: D(nov(d)), category: 'present', data: { date: nov(d), status: 'present' } })
  }
  await rec(A, 'leave', emp, { refId: paid, startDate: D(nov(3)), endDate: D(nov(5)), quantity: 3 })                       // approved, paid
  await rec(A, 'leave', emp, { refId: paid, startDate: D(nov(10)), endDate: D(nov(12)), quantity: 3, status: 'submitted' }) // waiting
  await rec(A, 'leave', emp, { refId: unpaid, startDate: D(nov(17)), endDate: D(nov(18)), quantity: 2 })                   // approved, unpaid
  await rec(A, 'attendance', emp, { startDate: D(nov(24)), category: 'absent', data: { date: nov(24), status: 'absent' } })
  // Another company's approved leave over the waiting days must cover nothing here.
  await rec(B, 'leave', emp, { refId: paid, startDate: D(nov(10)), endDate: D(nov(12)), quantity: 3 })
}, 120_000)
afterAll(() => { vi.useRealTimers() })

describe('payroll docked days', () => {
  it('approved paid leave is not docked; waiting leave, unpaid leave and absences are, each with its reason', async () => {
    const r = await attendanceWithin(A, emp, D(nov(1)), D(nov(30)), await getSettings(A))
    expect(r.absentDays).toBe(4)
    expect(r.unpaidLeaveDays).toBe(2)
    expect(r.dockedDays).toEqual([
      { date: nov(10), days: 1, reason: 'no_check_in', leaveWaiting: true },
      { date: nov(11), days: 1, reason: 'no_check_in', leaveWaiting: true },
      { date: nov(12), days: 1, reason: 'no_check_in', leaveWaiting: true },
      { date: nov(17), days: 1, reason: 'unpaid_leave' },
      { date: nov(18), days: 1, reason: 'unpaid_leave' },
      { date: nov(24), days: 1, reason: 'absent' },
    ])
    // The approved paid leave (3–5 Nov) is nowhere in the list.
    expect(r.dockedDays.some((d) => [nov(3), nov(4), nov(5)].includes(d.date))).toBe(false)
    const w = leaveWaitingWarnings(r, 'Docked Days')
    expect(w).toHaveLength(1)
    expect(w[0]).toContain('3 docked day(s) (10/11, 11/11, 12/11)')
  })

  it('once the waiting leave is approved those days are no longer docked', async () => {
    await prisma.hrRecord.updateMany({ where: { tenantId: A, section: 'leave', employeeId: emp, status: 'submitted' }, data: { status: 'approved' } })
    const r = await attendanceWithin(A, emp, D(nov(1)), D(nov(30)), await getSettings(A))
    expect(r.absentDays).toBe(1)
    expect(r.dockedDays.map((d) => d.date)).toEqual([nov(17), nov(18), nov(24)])
    expect(leaveWaitingWarnings(r)).toEqual([])
  })
})
