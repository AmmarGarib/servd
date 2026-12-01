// A leaver's last month is the full & final's, not the monthly payroll's (owner, 2026-12-01: "Basit has resigned,
// but it's showing up in payroll register … it should be reflecting in f&f section").
//   - resigned with a last working day in the month → not on that month's payroll, listed for the settlement;
//   - a resignation still waiting for approval that names a last working day in the month → the same;
//   - serving notice into a later month → still paid; the month before the last working day → still paid;
//   - company separation: another company's resignation record never takes this company's employee off.
import { describe, it, expect, beforeAll } from 'vitest'
import { serviceClient as prisma } from '../src/lib/prisma.js'
import { leaversForSettlement, payableEmployees } from '../src/modules/hr/service.js'

const stamp = Date.now()
const D = (s: string) => new Date(`${s}T00:00:00.000Z`)
let A: string, B: string
const ids: Record<string, string> = {}
const emp = async (tenantId: string, key: string, extra: Record<string, unknown> = {}) => {
  ids[key] = (await prisma.hrEmployee.create({ data: { tenantId, employeeCode: `LV-${key}-${stamp}`, fullName: `Leaver ${key}`, grossSalaryCents: 5_000_000, joiningDate: D('2025-01-01'), ...extra } as never })).id
}
const resign = (tenantId: string, employeeId: string, endDate: string, status: string) =>
  prisma.hrRecord.create({ data: { tenantId, section: 'resignation', formVersion: 0, employeeId, status, endDate: D(endDate), data: {} } as never })

beforeAll(async () => {
  A = (await prisma.tenant.create({ data: { name: `LV A ${stamp}`, slug: `lv-a-${stamp}` } })).id
  B = (await prisma.tenant.create({ data: { name: `LV B ${stamp}`, slug: `lv-b-${stamp}` } })).id
  await emp(A, 'stays')
  await emp(A, 'gone', { status: 'resigned', lastWorkingDay: D('2026-11-05') })
  await emp(A, 'waiting'); await resign(A, ids.waiting!, '2026-11-20', 'submitted')
  await emp(A, 'notice'); await resign(A, ids.notice!, '2026-12-15', 'submitted')
  await emp(A, 'rejected'); await resign(A, ids.rejected!, '2026-11-10', 'rejected')
  await emp(A, 'other'); await resign(B, ids.other!, '2026-11-10', 'submitted') // another company's record
}, 60_000)

describe('leavers are paid through full & final', () => {
  it('November: the resigned and the waiting leaver are off the payroll, everyone else is on', async () => {
    const on = new Set((await payableEmployees(A, '2026-11')).map((e) => e.id))
    expect(on.has(ids.stays!)).toBe(true)
    expect(on.has(ids.gone!)).toBe(false)
    expect(on.has(ids.waiting!)).toBe(false)
    expect(on.has(ids.notice!)).toBe(true)
    expect(on.has(ids.rejected!)).toBe(true)
    expect(on.has(ids.other!)).toBe(true)
    const left = await leaversForSettlement(A, '2026-11')
    expect(left.map((l) => [l.id, l.waiting]).sort()).toEqual([[ids.gone, false], [ids.waiting, true]].sort())
    expect(await leaversForSettlement(B, '2026-11')).toEqual([])
  })
  it('October (before the last working day) still pays them; December leaves the notice-server to the settlement', async () => {
    const oct = new Set((await payableEmployees(A, '2026-10')).map((e) => e.id))
    expect(oct.has(ids.gone!)).toBe(true)
    expect(oct.has(ids.waiting!)).toBe(true)
    const dec = new Set((await payableEmployees(A, '2026-12')).map((e) => e.id))
    expect(dec.has(ids.notice!)).toBe(false)
    expect(dec.has(ids.gone!)).toBe(false)
    expect(dec.has(ids.stays!)).toBe(true)
  })
})
