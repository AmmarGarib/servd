import type { FastifyInstance, FastifyRequest } from 'fastify'
import { z } from 'zod'
import path from 'path'
import { prisma } from '../../lib/prisma.js'
import { requireAuth, MANAGERS, ALL_STAFF, MARKETING_TEAM } from '../auth/middleware.js'
import { AppError, NotFoundError } from '../../lib/errors.js'
import { scopeTenantWhere, assertConceptOwned } from '../../lib/tenantScope.js'
import { moveToTrash, trashReasonOf } from '../../lib/trash.js'
import { takeSnapshot } from '../trash/snapshot.js'
import { TRASH_MARKETING } from '../trash/providers/masters/marketing.js'
import { FONT_FAMILY_RE, cleanFontFamily } from '../siteLayouts/schemas.js'

/** A font family is written inside a quoted CSS string on the storefront: a
 *  newline or quote in it breaks every brand token (review-storefront-1).
 *  Blank = "not given". Only the manual rename (PATCH) is strict — an upload
 *  CLEANS the family it is given (cleanFontFamily), because the admin builds
 *  it from the file name ("Inter-VariableFont_opsz,wght.ttf"). */
function assertFontFamily(v: string | null | undefined): void {
  const t = v?.trim()
  if (!t) return
  if (!FONT_FAMILY_RE.test(t)) {
    throw new AppError('FONT_FAMILY_INVALID', 'A font family name may use letters, numbers, spaces, _ . and - only (up to 120).', 422)
  }
}

const CATEGORIES = ['menu', 'marketing', 'shoot', 'kds', 'general'] as const
const KINDS = ['image', 'video', 'font', 'copy'] as const
type Kind = typeof KINDS[number]

// Media assets are company property: MediaAsset.tenantId is stamped with the
// uploader's ACTIVE company, the library lists only the companies in view, and
// delete is 404 for another company's asset. The table used to be global —
// any staff member browsed, and any manager deleted, every company's imagery.
//
// It is also the storefront content library (decision 41): images, videos,
// fonts and copy snippets, each optionally tagged and tied to one brand of the
// asset's own company. Copy snippets have no file (key/url '').

// Browsers disagree on a font's MIME type (and some send none), so a font is
// recognised by its extension and any of these types is signed as sent.
const FONT_EXTENSIONS = new Set(['.woff2', '.woff', '.ttf', '.otf'])
const FONT_CONTENT_TYPES = new Set([
  'font/woff2', 'font/woff', 'font/ttf', 'font/otf', 'font/sfnt',
  'application/font-woff', 'application/font-woff2', 'application/x-font-woff',
  'application/x-font-ttf', 'application/x-font-truetype', 'application/x-font-otf',
  'application/x-font-opentype', 'application/vnd.ms-opentype', 'application/font-sfnt',
  'application/octet-stream',
])

// Upload storage (Cloudflare R2) settings the presigner needs. With any of
// them unset lib/storage.ts still signs a URL — for a host such as
// `servd-media.undefined.r2.cloudflarestorage.com` — so every browser upload
// fails later with a misleading network/CORS error. Refuse up front instead;
// /health reports the same list as `checks.uploadStorage`. R2_BUCKET_NAME has
// a default and is not required.
export const R2_REQUIRED_ENV = ['R2_ACCOUNT_ID', 'R2_ACCESS_KEY_ID', 'R2_SECRET_ACCESS_KEY', 'R2_PUBLIC_URL'] as const

export function missingStorageEnv(env: NodeJS.ProcessEnv = process.env): string[] {
  return R2_REQUIRED_ENV.filter((k) => !env[k]?.trim())
}

/**
 * Documents and design files on a marketing board card (owner, 2026-11-03: PDFs and design files allowed) —
 * ONLY through the card upload (`allowDocuments`), never the general /media library upload. Matched by extension
 * (browsers send PSD / AI as '' or application/octet-stream), stored with a content type from this table.
 */
export const CARD_DOCUMENT_TYPES: Readonly<Record<string, string>> = {
  '.pdf': 'application/pdf',
  '.psd': 'image/vnd.adobe.photoshop',
  '.ai': 'application/postscript',
  '.eps': 'application/postscript',
  '.indd': 'application/x-indesign',
  '.fig': 'application/octet-stream',
  '.sketch': 'application/octet-stream',
  '.xd': 'application/octet-stream',
  '.zip': 'application/zip',
  '.doc': 'application/msword',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xls': 'application/vnd.ms-excel',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.ppt': 'application/vnd.ms-powerpoint',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
}
export function cardDocumentType(filename: string): string | null {
  return CARD_DOCUMENT_TYPES[path.extname(filename).toLowerCase()] ?? null
}

function kindOfUpload(filename: string, contentType: string): Exclude<Kind, 'copy'> | null {
  if (contentType.startsWith('image/')) return 'image'
  if (contentType.startsWith('video/')) return 'video'
  if (FONT_EXTENSIONS.has(path.extname(filename).toLowerCase()) && FONT_CONTENT_TYPES.has(contentType)) return 'font'
  return null
}

/** Tags from `a,b` / repeated query params / a JSON array: trimmed, deduped. */
function normaliseTags(raw: unknown): string[] {
  const list = Array.isArray(raw) ? raw : typeof raw === 'string' ? raw.split(',') : []
  const out = new Set<string>()
  for (const t of list) {
    if (typeof t !== 'string') continue
    const v = t.trim().slice(0, 40)
    if (v) out.add(v)
  }
  return [...out].slice(0, 20)
}

const tagsSchema = z.union([z.array(z.string()), z.string()]).optional().transform((v) => (v === undefined ? undefined : normaliseTags(v)))

function toDto(a: {
  id: string; kind: string; name: string | null; url: string; filename: string; contentType: string
  tags: string[]; conceptId: string | null; tenantId: string | null; text: string | null; fontFamily: string | null; category: string; createdAt: Date
}) {
  return {
    id: a.id, kind: a.kind, name: a.name ?? a.filename, url: a.url, filename: a.filename,
    contentType: a.contentType, tags: a.tags, conceptId: a.conceptId, tenantId: a.tenantId, text: a.text,
    fontFamily: a.fontFamily, category: a.category, createdAt: a.createdAt,
  }
}

/** A brand for an asset must be a brand of the asset's own company. */
async function assertBrandForAsset(req: FastifyRequest, conceptId: string, assetTenantId: string | null, mode: 'create' | 'write') {
  const concept = await assertConceptOwned(req, conceptId, mode)
  if (concept.tenantId !== assetTenantId) {
    throw new AppError('BRAND_NOT_IN_COMPANY', 'That brand belongs to another company', 422)
  }
}


export interface MediaUploadQuery {
  filename: string; contentType: string; category: string
  kind?: 'image' | 'video' | 'font'; name?: string; tags?: string[]; conceptId?: string; fontFamily?: string
  /** Marketing board card uploads only: PDFs and design files (CARD_DOCUMENT_TYPES) as kind 'document'. */
  allowDocuments?: boolean
}

/**
 * THE media upload: sign an R2 upload URL and pre-create the MediaAsset row in `tenantId`. GET /media/upload-url and
 * the marketing board's card-scoped upload (modules/marketingBoard — interns upload to their own cards without ever
 * reaching /media) both come here, so the type rules, storage check and library row are one.
 */
export async function presignMediaUpload(req: FastifyRequest, q: MediaUploadQuery, tenantId: string | null) {
  if (!tenantId) throw new AppError('NO_ACTIVE_COMPANY', 'Pick a company first', 422)

  const docType = q.allowDocuments && !kindOfUpload(q.filename, q.contentType) ? cardDocumentType(q.filename) : null
  if (docType) q = { ...q, contentType: docType }
  const kind: string | null = docType ? 'document' : kindOfUpload(q.filename, q.contentType)
  if (!kind) throw new AppError('MEDIA_TYPE_NOT_ALLOWED', `Files of type '${q.contentType || 'unknown'}' cannot be uploaded`, 422)
  if (q.kind && q.kind !== kind) throw new AppError('MEDIA_KIND_MISMATCH', `This file is a ${kind}, not a ${q.kind}`, 422)
  if (q.conceptId) await assertBrandForAsset(req, q.conceptId, tenantId, 'create')

  const missing = missingStorageEnv()
  if (missing.length > 0) {
    throw new AppError(
      'STORAGE_NOT_CONFIGURED',
      'File uploads are not set up on this server (Cloudflare R2 settings are missing). Ask IT to configure upload storage.',
      503,
      { missing },
    )
  }

  const { getSignedUploadUrl } = await import('../../lib/storage.js')
  const result = await getSignedUploadUrl(q.filename, q.contentType, q.category, kind === 'font' || kind === 'document' ? [q.contentType] : [])
    .catch((err: Error) => {
      if (/not allowed/.test(err.message)) throw new AppError('MEDIA_TYPE_NOT_ALLOWED', err.message, 422)
      throw err
    })

  const baseName = path.basename(q.filename, path.extname(q.filename))
  // Pre-create the MediaAsset record (url is public after upload completes)
  const asset = await prisma.mediaAsset.create({
    data: {
      tenantId,
      key:          result.key,
      url:          result.publicUrl,
      filename:     q.filename,
      contentType:  q.contentType,
      category:     q.category,
      kind,
      name:         q.name?.trim() || baseName,
      tags:         q.tags ?? [],
      conceptId:    q.conceptId ?? null,
      // The family (given, else from the name / file name) is cleaned to
      // the safe charset — never refused on upload.
      fontFamily:   kind === 'font' ? (cleanFontFamily(q.fontFamily) || cleanFontFamily(q.name) || cleanFontFamily(baseName) || 'Font') : null,
      uploadedById: req.staffUser!.id,
    },
  })

  // contentType: the type the upload URL was signed for — the browser must PUT with exactly this one.
  return { ...result, assetId: asset.id, contentType: q.contentType }
}

export async function mediaRoutes(fastify: FastifyInstance) {
  // GET /media/upload-url?filename&contentType&category&kind&name&tags&conceptId&fontFamily
  fastify.get<{ Querystring: Record<string, string | string[] | undefined> }>(
    '/upload-url',
    { preHandler: requireAuth(...ALL_STAFF) },
    async (req) => {
      const q = z.object({
        filename:    z.string().min(1).max(255),
        contentType: z.string().max(120).default(''),
        category:    z.string().max(40).default('general'),
        kind:        z.enum(['image', 'video', 'font']).optional(),
        name:        z.string().max(120).optional(),
        tags:        tagsSchema,
        conceptId:   z.string().min(1).optional(),
        fontFamily:  z.string().max(120).optional(),
      }).parse(req.query)
      // Picked from an editor ("all=1"): servd's own pages and kit are not one company's, so an upload made with no
      // company in view lands in the first company the person belongs to — never refused for want of a company.
      const own = req.staffUser?.memberTenantIds ?? []
      const tenantId = req.staffUser?.tenantId ?? (req.query['all'] === '1' ? own[0] ?? null : null)
      return presignMediaUpload(req, q, tenantId)
    },
  )

  // POST /media/:id/file {dataBase64} — the file goes through the API when the browser could not reach file storage
  // itself (owner, 2026-12-09: a logo upload was refused by the bucket's CORS rules). Only the uploader's own
  // just-made asset, in a company they belong to; images and fonts only (≤ 15 MB) — videos stay direct.
  fastify.post<{ Params: { id: string } }>(
    '/:id/file',
    { preHandler: requireAuth(...ALL_STAFF), bodyLimit: 22 * 1024 * 1024 },
    async (req) => {
      const { dataBase64 } = z.object({ dataBase64: z.string().min(1) }).parse(req.body)
      const asset = await prisma.mediaAsset.findFirst({
        where: { id: req.params.id, uploadedById: req.staffUser!.id, tenantId: { in: req.staffUser!.memberTenantIds ?? [] } },
        select: { id: true, key: true, contentType: true, kind: true, createdAt: true },
      })
      if (!asset || !asset.key) throw new NotFoundError('MediaAsset', req.params.id)
      if (asset.kind === 'video') throw new AppError('VIDEO_UPLOADS_DIRECT', 'Videos are uploaded straight to file storage', 422)
      if (Date.now() - asset.createdAt.getTime() > 15 * 60_000) throw new AppError('UPLOAD_EXPIRED', 'This upload has expired — start it again', 409)
      const body = Buffer.from(dataBase64, 'base64')
      if (body.length === 0) throw new AppError('FILE_EMPTY', 'The file is empty', 422)
      if (body.length > 15 * 1024 * 1024) throw new AppError('FILE_TOO_LARGE', 'Files sent this way must be 15 MB or less', 422)
      const { putObjectFromServer } = await import('../../lib/storage.js')
      try { await putObjectFromServer(asset.key, asset.contentType, body) }
      catch (err) {
        req.log.error({ err, assetId: asset.id }, 'media server-side upload failed')
        throw new AppError('STORAGE_REFUSED', 'File storage refused the upload from the server too. Ask IT to check the storage (R2) keys and bucket.', 502)
      }
      return { ok: true }
    },
  )

  // GET /media?kind=&tag=&conceptId=&q=&category=&limit=&cursor=
  fastify.get<{ Querystring: Record<string, string | undefined> }>(
    '/',
    { preHandler: requireAuth(...ALL_STAFF) },
    async (req) => {
      const q = req.query
      const limit  = Math.min(Math.max(parseInt(q['limit'] ?? '200', 10) || 200, 1), 500)
      const kind   = KINDS.includes(q['kind'] as Kind) ? q['kind'] : undefined
      const cat    = q['category']
      const needle = q['q']?.trim()

      const assets = await prisma.mediaAsset.findMany({
        where: {
          // all=1 (an editor's picker): every company the person belongs to, whatever company is in view — servd's own
          // pages and kit are not one company's. Never wider than their own companies.
          ...(q['all'] === '1' ? { tenantId: { in: req.staffUser!.memberTenantIds ?? [] } } : await scopeTenantWhere(req, 'read')),
          // Clock-in selfies and waste-log evidence photos share the upload
          // path; they are not library content (the waste log links its own).
          ...(cat && CATEGORIES.includes(cat as typeof CATEGORIES[number]) ? { category: cat } : { category: { notIn: ['clockin', 'waste'] } }),
          ...(kind ? { kind } : {}),
          ...(q['tag'] ? { tags: { has: q['tag'] } } : {}),
          ...(q['conceptId'] ? { conceptId: q['conceptId'] } : {}),
          ...(needle ? {
            OR: [
              { name:     { contains: needle, mode: 'insensitive' as const } },
              { filename: { contains: needle, mode: 'insensitive' as const } },
              { text:     { contains: needle, mode: 'insensitive' as const } },
              { tags:     { has: needle } },
            ],
          } : {}),
          ...(q['cursor'] ? { id: { lt: q['cursor'] } } : {}),
        },
        orderBy: { createdAt: 'desc' },
        take: limit,
      })
      return assets.map(toDto)
    },
  )

  // POST /media/copy — a reusable copy snippet (headline, blurb, CTA text).
  fastify.post(
    '/copy',
    { preHandler: requireAuth(...MARKETING_TEAM) },
    async (req, reply) => {
      const body = z.object({
        name:      z.string().trim().min(1).max(120),
        text:      z.string().min(1).max(20_000),
        tags:      tagsSchema,
        conceptId: z.string().min(1).nullish(),
      }).parse(req.body)
      const tenantId = req.staffUser?.tenantId
      if (!tenantId) throw new AppError('NO_ACTIVE_COMPANY', 'Pick a company first', 422)
      if (body.conceptId) await assertBrandForAsset(req, body.conceptId, tenantId, 'create')
      const asset = await prisma.mediaAsset.create({
        data: {
          tenantId, kind: 'copy', key: '', url: '', filename: body.name, contentType: 'text/plain',
          category: 'marketing', name: body.name, text: body.text, tags: body.tags ?? [],
          conceptId: body.conceptId ?? null, uploadedById: req.staffUser!.id,
        },
      })
      return reply.status(201).send(toDto(asset))
    },
  )

  // PATCH /media/:id — library fields only; the file itself never changes.
  fastify.patch<{ Params: { id: string } }>(
    '/:id',
    { preHandler: requireAuth(...MARKETING_TEAM) },
    async (req) => {
      const body = z.object({
        name:       z.string().trim().min(1).max(120).optional(),
        tags:       tagsSchema,
        conceptId:  z.string().min(1).nullish(),
        text:       z.string().max(20_000).nullish(),
        fontFamily: z.string().trim().max(120).nullish(),
      }).parse(req.body)
      assertFontFamily(body.fontFamily)
      const asset = await prisma.mediaAsset.findFirst({
        where: { id: req.params.id, ...(await scopeTenantWhere(req, 'write')) },
        select: { id: true, tenantId: true, kind: true },
      })
      if (!asset) throw new NotFoundError('MediaAsset', req.params.id)
      if (body.conceptId) await assertBrandForAsset(req, body.conceptId, asset.tenantId, 'write')
      if (asset.kind === 'copy' && body.text !== undefined && !body.text) {
        throw new AppError('COPY_TEXT_REQUIRED', 'A copy snippet needs its text', 422)
      }
      const saved = await prisma.mediaAsset.update({
        where: { id: asset.id },
        data: {
          ...(body.name !== undefined ? { name: body.name } : {}),
          ...(body.tags !== undefined ? { tags: body.tags } : {}),
          ...(body.conceptId !== undefined ? { conceptId: body.conceptId } : {}),
          ...(body.text !== undefined ? { text: body.text } : {}),
          ...(body.fontFamily !== undefined && asset.kind === 'font' ? { fontFamily: body.fontFamily || null } : {}),
        },
      })
      return toDto(saved)
    },
  )

  // DELETE /media/:id — managers only; removes DB record (R2 object stays for CDN cache)
  fastify.delete<{ Params: { id: string } }>(
    '/:id',
    { preHandler: requireAuth(...MANAGERS) },
    async (req, reply) => {
      const asset = await prisma.mediaAsset.findFirst({
        where: { id: req.params.id, ...(await scopeTenantWhere(req, 'write')) },
      })
      if (!asset) throw new NotFoundError('MediaAsset', req.params.id)
      // Row only: the stored file is not deleted today and stays that way, so a
      // restore brings back a working asset. The row is kept whole in the Trash.
      await prisma.$transaction(async (tx) => {
        await moveToTrash(tx, req, {
          type: TRASH_MARKETING.media_asset, entityId: asset.id, tenantId: asset.tenantId, conceptId: asset.conceptId,
          title: asset.name || asset.filename, subtitle: asset.kind, reason: trashReasonOf(req),
          parent: asset.conceptId ? { type: 'brand', id: asset.conceptId } : null,
          snapshot: takeSnapshot('MediaAsset', asset),
        })
        await tx.mediaAsset.delete({ where: { id: asset.id } })
      })
      return reply.status(204).send()
    },
  )
}
