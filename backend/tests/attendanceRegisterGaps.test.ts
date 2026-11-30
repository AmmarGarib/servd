// Attendance register — days with no record (owner, 2026-11-30: "Add a filter in attendance to check In/Out/Absent,
// employee wise, and day off filter also"). Company default rota: 11:00–19:00, Monday off.
//   - a working day with no attendance record is listed Absent (computed, not stored); a Monday is Off day;
//   - a day with a record keeps its record row; days before joining / after the last working day are not listed;
//   - status filters: absent, off_day, in (checked in, not out), out (checked out); summary counts every status;
//   - company separation: company B's HR asking for company A's employee gets no rows.
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import Fastify, { type FastifyInstance } from 'fastify'
import bcrypt from 'bcryptjs'
import { serviceClient as prisma } from '../src/lib/prisma.js'
import { issueStaffSession } from '../src/modules/auth/service.js'
import { AppError } from '../src/lib/errors.js'
import { hrRoutes } from '../src/modules/hr/routes.js'

let app: FastifyInstance
let tA: string, tB: string, e1: string, e2: string
const tok: Record<string, string> = {}
const stamp = Date.now()
type Row = { id: string; values: string[]; statusKey: string; computed?: boolean }
const reg = async (who: string, qs: string) => {
  const r = await app.inject({ method: 'GET', url: `/hr/attendance/register?${qs}`, headers: { authorization: `Bearer ${tok[who]}` } })
  expect(r.statusCode).toBe(200)
  return r.json() as { rows: Row[]; summary: Record<string, number>; gapsIncluded: boolean }
}
async function mkHr(key: string, tenantId: string) {
  const u = await prisma.user.create({ data: { name: key, email: `${key}.reggap.${stamp}@gsfoods.pk`, password: await bcrypt.hash('x-Password-1', 4), role: 'hr' as never, isActive: true, accountStatus: 'active', tenantId } })
  tok[key] = (issueStaffSession(u) as { accessToken: string }).accessToken
}
const day = (tenantId: string, employeeId: string, date: string, category: string, data: Record<string, unknown>) =>
  prisma.hrRecord.create({ data: { tenantId, section: 'attendance', formVersion: 0, employeeId, startDate: new Date(`${date}T00:00:00.000Z`), category, status: 'approved', data: { date, status: category, ...data } as never } })

beforeAll(async () => {
  tA = (await prisma.tenant.create({ data: { name: 'Gap Co A', slug: `gap-a-${stamp}` } })).id
  tB = (await prisma.tenant.create({ data: { name: 'Gap Co B', slug: `gap-b-${stamp}` } })).id
  await mkHr('hrA', tA); await mkHr('hrB', tB)
  // 2026-11-02 is a Monday. e1 joined on Tue 3 Nov; e2 left on Thu 5 Nov.
  e1 = (await prisma.hrEmployee.create({ data: { tenantId: tA, employeeCode: 'GA-001', fullName: 'Basit Ali', grossSalaryCents: 5_000_000, joiningDate: new Date('2026-11-03') } })).id
  e2 = (await prisma.hrEmployee.create({ data: { tenantId: tA, employeeCode: 'GA-002', fullName: 'Left Early', grossSalaryCents: 5_000_000, joiningDate: new Date('2025-01-01'), status: 'resigned', lastWorkingDay: new Date('2026-11-05') } })).id
  await day(tA, e1, '2026-11-03', 'present', { checkIn: '11:00', checkOut: '19:00' })
  await day(tA, e1, '2026-11-04', 'present', { checkIn: '11:05' }) // still in
  app = Fastify()
  app.setErrorHandler((err, _req, reply) => (err instanceof AppError
    ? reply.status(err.statusCode).send({ error: { code: err.code, message: err.message } })
    : reply.status(500).send({ error: { code: 'INTERNAL', message: (err as Error).message } })))
  await app.register(hrRoutes, { prefix: '/hr' })
  await app.ready()
}, 60_000)
afterAll(async () => { await app?.close() })

describe('attendance register: absents and days off with no record', () => {
  it('one employee: records, computed absents and the Monday off, inside the days employed', async () => {
    const r = await reg('hrA', `from=2026-11-01&to=2026-11-10&employeeId=${e1}`)
    expect(r.gapsIncluded).toBe(true)
    expect(r.rows.map((x) => [x.values[0], x.statusKey, !!x.computed])).toEqual([
      ['2026-11-03', 'present', false], ['2026-11-04', 'present', false],
      ['2026-11-05', 'absent', true], ['2026-11-06', 'absent', true], ['2026-11-07', 'absent', true], ['2026-11-08', 'absent', true],
      ['2026-11-09', 'off_day', true], ['2026-11-10', 'absent', true],
    ])
    expect(r.summary).toMatchObject({ present: 2, absent: 5, off_day: 1, in: 1, out: 1 })
    const gap = r.rows.find((x) => x.id === `gap:${e1}:2026-11-05`)!
    expect(gap.values[14]).toBe('Absent')
    expect(gap.values[4]).toBe('Basit Ali')
    expect(gap.values[11]).toBe('No record')
    // Nothing was stored.
    expect(await prisma.hrRecord.count({ where: { tenantId: tA, section: 'attendance', employeeId: e1 } })).toBe(2)
  })

  it('status filters: absent, day off, in, out', async () => {
    const q = (s: string) => reg('hrA', `from=2026-11-01&to=2026-11-10&employeeId=${e1}&status=${s}`)
    expect((await q('absent')).rows.map((x) => x.values[0])).toEqual(['2026-11-05', '2026-11-06', '2026-11-07', '2026-11-08', '2026-11-10'])
    expect((await q('off_day')).rows.map((x) => x.values[0])).toEqual(['2026-11-09'])
    expect((await q('in')).rows.map((x) => x.values[0])).toEqual(['2026-11-04'])
    expect((await q('out')).rows.map((x) => x.values[0])).toEqual(['2026-11-03'])
    // The summary still counts everything, whatever the filter.
    expect((await q('off_day')).summary).toMatchObject({ absent: 5, present: 2 })
  })

  it('everyone: someone who left is listed only up to the last working day; a long range skips the computed days', async () => {
    const r = await reg('hrA', 'from=2026-11-01&to=2026-11-10&status=absent')
    const left = r.rows.filter((x) => x.values[3] === 'GA-002').map((x) => x.values[0])
    expect(left).toEqual(['2026-11-01', '2026-11-03', '2026-11-04', '2026-11-05'])
    const long = await reg('hrA', 'from=2026-09-01&to=2026-11-10')
    expect(long.gapsIncluded).toBe(false)
    expect(long.rows.every((x) => !x.computed)).toBe(true)
    // One employee over the same long range still gets them.
    expect((await reg('hrA', `from=2026-09-01&to=2026-11-10&employeeId=${e1}`)).gapsIncluded).toBe(true)
  })

  it('company B never sees company A’s employee', async () => {
    const r = await reg('hrB', `from=2026-11-01&to=2026-11-10&employeeId=${e1}`)
    expect(r.rows).toEqual([])
    expect((await reg('hrB', 'from=2026-11-01&to=2026-11-10')).rows).toEqual([])
  })
})
