/**
 * "Not a stock item" (owner, 2026-12-09: "Water needs to be blacked out from stock. Some ingredients are not a stock
 * item"). The tick is the servd master's: every company's item follows; nothing is ever drawn, short or received.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { randomUUID } from 'node:crypto'
import Fastify, { type FastifyInstance } from 'fastify'
import { ZodError } from 'zod'
import { serviceClient as prisma } from '../src/lib/prisma.js'
import { AppError } from '../src/lib/errors.js'
import { addLotTx, ensureFifoReady, siteOnHand } from '../src/lib/stockLedger.js'
import { findOrCreateMasterTx, ensureCompanyItemForMasterTx } from '../src/lib/ingredientMaster.js'
import { ingestOrder, deductInventoryForOrder } from '../src/modules/orders/service.js'
import { crosschecksRoutes } from '../src/modules/crosschecks/routes.js'
import { ingredientMasterRoutes } from '../src/modules/ingredientMaster/routes.js'
import { mkCompany, mkUser, type Company, type Who } from './connectorsFixtures.js'

let app: FastifyInstance
let A: Company
let B: Company
const u: Record<string, Who> = {}
let waterMaster: string
let waterA: string
let waterB: string
let salt: string
let brine: string
let soup: string
const tag = randomUUID().slice(0, 6)

const call = (who: Who, method: 'POST' | 'PATCH', url: string, payload?: unknown) =>
  app.inject({ method, url, ...(payload !== undefined ? { payload: payload as Record<string, unknown> } : {}), headers: { authorization: `Bearer ${who.token}` } })
const lot = (itemId: string, qty: number) => prisma.$transaction((tx) => addLotTx(tx, {
  tenantId: A.tenantId, inventoryItemId: itemId, qty, unitCostCents: 1_000, kind: 'opening', lotSourceType: 'opening',
  lotSourceId: `ns-${randomUUID()}`, movementSourceType: 'test', movementSourceId: `ns-${randomUUID()}`, receivedAt: new Date(Date.now() - 86_400_000), locationId: A.locationId,
}))

beforeAll(async () => {
  A = await mkCompany('ns-a')
  B = await mkCompany('ns-b')
  await prisma.conceptLocation.create({ data: { conceptId: A.conceptId, locationId: A.locationId, isPrimary: true } })
  u.mgrA = await mkUser('nsMgrA', 'manager', A.tenantId)
  u.cookA = await mkUser('nsCookA', 'boh', A.tenantId)
  await ensureFifoReady(A.tenantId)
  await ensureFifoReady(B.tenantId)
  // The shared setup builds the SQL-only master keys alongside this hook — wait for them before the first insert.
  for (let i = 0; i < 200; i++) {
    const n = await prisma.$queryRaw<Array<{ n: bigint }>>`SELECT count(*) AS n FROM pg_indexes WHERE indexname IN ('ingredient_masters_name_unit_live_key', 'inventory_items_tenant_master_live_key')`
    if (Number(n[0]!.n) === 2) break
    await new Promise((r) => setTimeout(r, 100))
  }
  const { master } = await findOrCreateMasterTx(prisma, { name: `Water ${tag}`, unit: 'g', category: 'dry_goods' }, { userId: null, tenantId: A.tenantId }, 'approved')
  waterMaster = master.id
  waterA = (await ensureCompanyItemForMasterTx(prisma, A.tenantId, master.id)).id
  waterB = (await ensureCompanyItemForMasterTx(prisma, B.tenantId, master.id)).id
  salt = (await prisma.inventoryItem.create({ data: { name: `Salt ${tag}`, unit: 'g', tenantId: A.tenantId, category: 'dry_goods', unitCostCents: 10 } })).id
  brine = (await prisma.recipe.create({ data: {
    kind: 'component', name: `Brine ${tag}`, yieldGrams: 500, status: 'production', tenantId: A.tenantId,
    ingredients: { create: [{ inventoryItemId: waterA, quantity: 500, unit: 'g' }, { inventoryItemId: salt, quantity: 9, unit: 'g' }] },
  } })).id
  const cat = await prisma.category.findFirstOrThrow({ where: { conceptId: A.conceptId } })
  soup = (await prisma.menuItem.create({ data: { conceptId: A.conceptId, categoryId: cat.id, name: `Soup ${tag}`, priceCents: 50_000 } })).id
  await prisma.recipe.create({ data: {
    kind: 'plate', menuItemId: soup, servings: 1, status: 'production', tenantId: A.tenantId,
    ingredients: { create: [{ inventoryItemId: waterA, quantity: 300, unit: 'g' }, { inventoryItemId: salt, quantity: 2, unit: 'g' }] },
  } })
  app = Fastify()
  app.setErrorHandler((err, _req, reply) => {
    if (err instanceof AppError) return reply.status(err.statusCode).send({ error: { code: err.code, message: err.message, details: err.details } })
    if (err instanceof ZodError) return reply.status(400).send({ error: { code: 'VALIDATION_ERROR', issues: err.issues } })
    return reply.status(500).send({ error: { code: 'INTERNAL', message: (err as Error).message } })
  })
  await app.register(crosschecksRoutes)
  await app.register(ingredientMasterRoutes, { prefix: '/ingredient-master' })
  await app.ready()
}, 60_000)
afterAll(async () => { await app?.close() })

describe('an ingredient marked "Not a stock item"', () => {
  it('before the tick, a batch needing water with none on hand is refused', async () => {
    await lot(salt, 100)
    const r = await call(u.cookA!, 'POST', '/prep-batches', { recipeId: brine, itemName: 'Brine', batches: 1, actualYieldQty: 500, unit: 'g', locationId: A.locationId })
    expect(r.statusCode, r.body).toBe(409)
    expect(r.json().error.code).toBe('INSUFFICIENT_STOCK')
  })

  it('a cook cannot set it; a manager sets it once and EVERY company\'s item follows', async () => {
    expect((await call(u.cookA!, 'PATCH', `/ingredient-master/${waterMaster}`, { notStocked: true })).statusCode).toBe(403)
    const r = await call(u.mgrA!, 'PATCH', `/ingredient-master/${waterMaster}`, { notStocked: true })
    expect(r.statusCode, r.body).toBe(200)
    expect(r.json().notStocked).toBe(true)
    expect((await prisma.inventoryItem.findUniqueOrThrow({ where: { id: waterA } })).notStocked).toBe(true)
    expect((await prisma.inventoryItem.findUniqueOrThrow({ where: { id: waterB } })).notStocked).toBe(true)
  })

  it('the batch now saves: salt is drawn, water is not, and nothing is recorded against water', async () => {
    const r = await call(u.cookA!, 'POST', '/prep-batches', { recipeId: brine, itemName: 'Brine', batches: 1, actualYieldQty: 500, unit: 'g', locationId: A.locationId })
    expect(r.statusCode, r.body).toBe(201)
    expect(await siteOnHand(prisma, salt, A.locationId)).toBeCloseTo(91)
    expect(await prisma.stockMovement.count({ where: { inventoryItemId: waterA } })).toBe(0)
  })

  it('a sale draws nothing and records no shortfall for it', async () => {
    const { order } = await ingestOrder({
      source: 'manual', external_id: randomUUID(), concept_id: A.conceptId, placed_at: new Date().toISOString(),
      customer_id: null, customer_name: null, loyalty_points_earned: null, delivery_notes: null, estimated_pickup: null,
      fulfilment_type: 'dine_in',
      items: [{ externalItemId: '', menuItemId: soup, name: 'Soup', quantity: 1, unitPriceCents: 50_000, modifiers: [] }],
      payment: { provider: null, amountCents: 50_000, status: 'pending' },
    })
    await deductInventoryForOrder(order.id)
    expect(await siteOnHand(prisma, salt, A.locationId)).toBeCloseTo(89)
    expect(await prisma.stockMovement.count({ where: { inventoryItemId: waterA } })).toBe(0)
    expect((await prisma.inventoryItem.findUniqueOrThrow({ where: { id: waterA } })).currentStock).toBe(0)
  })

  it('it can never be received as stock', async () => {
    await expect(lot(waterA, 10)).rejects.toMatchObject({ code: 'NOT_A_STOCK_ITEM' })
  })

  it('an ingredient a company still holds cannot be marked', async () => {
    const { master } = await findOrCreateMasterTx(prisma, { name: `Stock ${tag}`, unit: 'g', category: 'dry_goods' }, { userId: null, tenantId: A.tenantId }, 'approved')
    const item = (await ensureCompanyItemForMasterTx(prisma, A.tenantId, master.id)).id
    await lot(item, 50)
    const r = await call(u.mgrA!, 'PATCH', `/ingredient-master/${master.id}`, { notStocked: true })
    expect(r.statusCode).toBe(409)
    expect(r.json().error.code).toBe('NOT_STOCKED_HAS_STOCK')
  })
})
