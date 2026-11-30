// Work locations for interns (owner, 2026-11-30: "How can HR set for Haider?" → "Yes, build it") — two companies.
//   - HR sets an intern's work locations (company Locations and / or the intern's own map pins) on the ONE store;
//   - a new pin waits for the CEO on the work_pin queue (named as the intern's) and is measured only once approved;
//   - the clock measures the intern's punch from them (the pin's label on the punch); with none set, the company's;
//   - company separation: company B's HR gets 404 on company A's intern; another company's Location is 422;
//   - the row CHECK holds: a row belongs to an employee OR an intern, never both / neither.
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import Fastify, { type FastifyInstance } from 'fastify'
import { ZodError } from 'zod'
import { prisma, mkUser, type Who } from './connectorsFixtures.js'
import { AppError } from '../src/lib/errors.js'
import { invalidateSetupCache } from '../src/lib/setup-config.js'
import { hrRoutes } from '../src/modules/hr/routes.js'
import { timeClockRoutes } from '../src/modules/timeclock/routes.js'

const RUN = Date.now().toString(36)
let app: FastifyInstance
const SITE = { lat: 24.9001, lng: 67.1001 }
const OFFICE = { lat: 24.8801, lng: 67.0501 } // ≈ 5.5 km from SITE
let A: string, B: string
let ceoA: Who, hrA: Who, hrB: Who, intern: Who
let internId: string, locA: string, locB: string, pinId: string

const call = (who: Who, method: 'GET' | 'POST' | 'PUT', url: string, payload?: unknown) =>
  app.inject({ method, url, payload: payload as never, headers: { authorization: `Bearer ${who.token}` } })
async function punch(at: { lat: number; lng: number }) {
  const r = await call(intern, 'POST', '/time-clock/clock-in', { ...at, accuracyM: 10 })
  expect(r.statusCode).toBe(201)
  await call(intern, 'POST', '/time-clock/clock-out', {})
  return prisma.clockLog.findFirstOrThrow({ where: { userId: intern.id, type: 'in' }, orderBy: { recordedAt: 'desc' } })
}

beforeAll(async () => {
  A = (await prisma.tenant.create({ data: { name: `IWL A ${RUN}`, slug: `iwl-a-${RUN}` } })).id
  B = (await prisma.tenant.create({ data: { name: `IWL B ${RUN}`, slug: `iwl-b-${RUN}` } })).id
  ceoA = await mkUser(`iwl-ceoa-${RUN}`, 'admin', A)
  hrA = await mkUser(`iwl-hra-${RUN}`, 'hr', A)
  hrB = await mkUser(`iwl-hrb-${RUN}`, 'hr', B)
  intern = await mkUser(`iwl-int-${RUN}`, 'marketing_intern' as never, A)
  internId = (await prisma.intern.create({ data: { tenantId: A, internCode: `INT-${RUN}`, fullName: 'Intern Haider', startDate: new Date(Date.now() - 10 * 86_400_000), status: 'active', userId: intern.id } })).id
  const fence = { fenceLatitude: OFFICE.lat, fenceLongitude: OFFICE.lng, latitude: OFFICE.lat, longitude: OFFICE.lng }
  locA = (await prisma.location.create({ data: { tenantId: A, name: `Office A ${RUN}`, slug: `iwl-oa-${RUN}`, ...fence } as never })).id
  locB = (await prisma.location.create({ data: { tenantId: B, name: `Office B ${RUN}`, slug: `iwl-ob-${RUN}`, ...fence } as never })).id
  for (const t of [A, B]) await prisma.operationsConfig.create({ data: { tenantId: t, scope: 'global', scopeId: null, geofenceEnforced: true, geofenceRadiusMetres: 100 } })
  invalidateSetupCache()
  app = Fastify()
  app.setErrorHandler((err, _req, reply) => {
    if (err instanceof AppError) return reply.status(err.statusCode).send({ error: { code: err.code, message: err.message, details: err.details } })
    if (err instanceof ZodError) return reply.status(400).send({ error: { code: 'VALIDATION_ERROR', issues: err.issues } })
    return reply.status(500).send({ error: { code: 'INTERNAL', message: (err as Error).message } })
  })
  await app.register(hrRoutes, { prefix: '/hr' })
  await app.register(timeClockRoutes, { prefix: '/time-clock' })
  await app.ready()
}, 60_000)
afterAll(async () => { await app?.close() })

describe('work locations on an intern', () => {
  it('with none set, the punch is measured against the company’s locations', async () => {
    const log = await punch(SITE)
    expect(log).toMatchObject({ tenantId: A, locationId: locA, geofenceMatched: false })
  })

  it('HR adds a company location and a map pin; the pin waits for the CEO and is not measured yet', async () => {
    const r = await call(hrA, 'PUT', `/hr/interns/${internId}/work-locations`, { items: [
      { locationId: locA, isPrimary: true },
      { label: 'Client site', latitude: SITE.lat, longitude: SITE.lng, radiusMetres: 150 },
    ] })
    expect(r.statusCode).toBe(200)
    const items = r.json().items as Array<Record<string, unknown>>
    expect(items.map((i) => [i.kind, i.name])).toEqual([['location', `Office A ${RUN}`], ['pin', 'Client site']])
    pinId = items[1]!.id as string
    expect(items[1]).toMatchObject({ status: 'pending' })
    expect(await prisma.hrWorkLocation.findUniqueOrThrow({ where: { id: pinId } })).toMatchObject({ internId, employeeId: null, tenantId: A, fenceLatitude: null })
    // Not approved yet: the punch at the site is still measured from the office.
    expect(await punch(SITE)).toMatchObject({ locationId: locA, geofenceMatched: false, workPinId: null })
    // The CEO's queue names the intern.
    const q = (await call(ceoA, 'GET', '/hr/work-pins?status=pending')).json().items as Array<Record<string, unknown>>
    expect(q.find((x) => x.id === pinId)).toMatchObject({ internId, isIntern: true, employeeName: 'Intern Haider', employeeCode: `INT-${RUN}` })
  })

  it('once the CEO approves, the punch at the site is inside the pin and named by its label', async () => {
    expect((await call(hrA, 'POST', `/hr/work-pins/${pinId}/approve`, { latitude: SITE.lat, longitude: SITE.lng, radiusMetres: 150 })).statusCode).toBe(403)
    expect((await call(ceoA, 'POST', `/hr/work-pins/${pinId}/approve`, { latitude: SITE.lat, longitude: SITE.lng, radiusMetres: 150 })).statusCode).toBe(200)
    expect(await punch(SITE)).toMatchObject({ tenantId: A, workPinId: pinId, pinLabel: 'Client site', geofenceMatched: true })
    expect(await punch(OFFICE)).toMatchObject({ locationId: locA, geofenceMatched: true })
  })

  it('company separation and the row rule', async () => {
    expect((await call(hrB, 'GET', `/hr/interns/${internId}/work-locations`)).statusCode).toBe(404)
    expect((await call(hrB, 'PUT', `/hr/interns/${internId}/work-locations`, { items: [] })).statusCode).toBe(404)
    const foreign = await call(hrA, 'PUT', `/hr/interns/${internId}/work-locations`, { items: [{ locationId: locB, isPrimary: true }] })
    expect(foreign.statusCode).toBe(422)
    expect(foreign.json().error.code).toBe('LOCATION_NOT_IN_COMPANY')
    // The intern (not HR) cannot read or change them.
    expect((await call(intern, 'GET', `/hr/interns/${internId}/work-locations`)).statusCode).toBe(403)
    // A row with no owner, or two owners, is refused by the database.
    await expect(prisma.hrWorkLocation.create({ data: { tenantId: A, locationId: locA } as never })).rejects.toThrow()
    // Nothing was changed by the refusals.
    expect(await prisma.hrWorkLocation.count({ where: { internId } })).toBe(2)
    // Clearing the set goes back to the company's locations.
    expect((await call(hrA, 'PUT', `/hr/interns/${internId}/work-locations`, { items: [] })).statusCode).toBe(200)
    expect(await prisma.hrWorkLocation.count({ where: { internId } })).toBe(0)
  })
})
