// The editor's picker reads every company the person belongs to (all=1), and a file may go through the API when the
// browser cannot reach file storage (POST /media/:id/file). Two companies: B never sees or writes A's.
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest'
import Fastify, { type FastifyInstance } from 'fastify'
import { ZodError } from 'zod'
import { serviceClient as prisma } from '../src/lib/prisma.js'
import { AppError } from '../src/lib/errors.js'
import { mkCompany, mkUser, type Company, type Who } from './connectorsFixtures.js'

const put = vi.fn(async (_key: string, _type: string, _body: Buffer) => {})
vi.mock('../src/lib/storage.js', () => ({ putObjectFromServer: (k: string, t: string, b: Buffer) => put(k, t, b), getSignedUploadUrl: vi.fn() }))
import { mediaRoutes } from '../src/modules/media/routes.js'

let app: FastifyInstance
let A: Company, B: Company
let ceo: Who, mktA: Who, mktA2: Who, mktB: Who
const call = (who: Who, method: 'GET' | 'POST', url: string, payload?: unknown, tenant?: string) =>
  app.inject({ method, url, ...(payload !== undefined ? { payload: payload as Record<string, unknown> } : {}),
    headers: { authorization: `Bearer ${who.token}`, ...(tenant ? { 'x-servd-active-tenant': tenant } : {}) } })
const mk = (tenantId: string, by: string, name: string, kind = 'image') => prisma.mediaAsset.create({
  data: { tenantId, key: `general/${name}.png`, url: `https://m/${name}.png`, filename: `${name}.png`, contentType: 'image/png', kind, name, uploadedById: by } })

beforeAll(async () => {
  A = await mkCompany('medp-a'); B = await mkCompany('medp-b')
  ceo = await mkUser('medpCeo', 'admin', A.tenantId)
  await prisma.tenantMember.create({ data: { tenantId: B.tenantId, userId: ceo.id } })
  mktA = await mkUser('medpMktA', 'marketing', A.tenantId)
  mktA2 = await mkUser('medpMktA2', 'marketing', A.tenantId)
  mktB = await mkUser('medpMktB', 'marketing', B.tenantId)
  app = Fastify()
  app.setErrorHandler((err, _req, reply) => {
    if (err instanceof AppError) return reply.status(err.statusCode).send({ error: { code: err.code, message: err.message } })
    if (err instanceof ZodError) return reply.status(400).send({ error: { code: 'VALIDATION_ERROR' } })
    return reply.status((err as { statusCode?: number }).statusCode ?? 500).send({ error: { code: 'ERR', message: (err as Error).message } })
  })
  await app.register(mediaRoutes, { prefix: '/media' })
  await app.ready()
}, 60_000)
afterAll(async () => { await app?.close() })

describe('the picker and the through-the-server upload', () => {
  it('all=1 lists every company the person belongs to, never another company', async () => {
    const a = await mk(A.tenantId, mktA.id, `medp-a-${Date.now()}`)
    const b = await mk(B.tenantId, mktB.id, `medp-b-${Date.now()}`)
    const ids = async (who: Who, url: string, t?: string) => (await call(who, 'GET', url, undefined, t)).json().map((x: { id: string }) => x.id) as string[]
    const both = await ids(ceo, '/media?all=1', A.tenantId)
    expect(both).toContain(a.id); expect(both).toContain(b.id)
    const onlyA = await ids(mktA, '/media?all=1')
    expect(onlyA).toContain(a.id); expect(onlyA).not.toContain(b.id)
    const onlyB = await ids(mktB, '/media?all=1')
    expect(onlyB).toContain(b.id); expect(onlyB).not.toContain(a.id)
  })

  it('only the uploader sends the file through the API; other people and other companies get 404; videos refused', async () => {
    const a = await mk(A.tenantId, mktA.id, `medp-up-${Date.now()}`)
    const data = { dataBase64: Buffer.from('png-bytes').toString('base64') }
    expect((await call(mktB, 'POST', `/media/${a.id}/file`, data)).statusCode).toBe(404)
    expect((await call(mktA2, 'POST', `/media/${a.id}/file`, data)).statusCode).toBe(404)
    expect(put).not.toHaveBeenCalled()
    const ok = await call(mktA, 'POST', `/media/${a.id}/file`, data)
    expect(ok.statusCode, ok.body).toBe(200)
    expect(put).toHaveBeenCalledTimes(1)
    expect(put.mock.calls[0]![0]).toBe(a.key)
    expect(put.mock.calls[0]![2].toString()).toBe('png-bytes')
    const v = await mk(A.tenantId, mktA.id, `medp-vid-${Date.now()}`, 'video')
    const r = await call(mktA, 'POST', `/media/${v.id}/file`, data)
    expect(r.statusCode).toBe(422)
    expect(r.json().error.code).toBe('VIDEO_UPLOADS_DIRECT')
  })
})
