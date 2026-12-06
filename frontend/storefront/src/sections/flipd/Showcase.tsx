// Flipd's customer-facing home sections (owner, 2026-12-06: "the website isn't consumer facing, has random facts
// from brand book … make spaces for product photography"). Server components — no hooks.
//
//   flipd.lineup  — the dishes, straight from the LIVE menu (name, line, price, photo). No copy to keep in step: a
//                   dish's photo is the one on its menu item (admin → Menu), or a card-level upload here.
//   flipd.gallery — three photo frames for product / place photography, each with a short caption.
//   flipd.how     — how ordering works, in three steps.
//
// A frame with no photo yet is a designed tile (checker edge, the caption in display type), never a grey box: the
// page reads as finished today and gets better as the photography lands.

import { formatBrandName } from '../../lib/concept'
import type { SectionProps } from '../types'
import { safeSrc, str, link, list } from '../safe'
import { fetchBrandMenu, pkr, type MenuItem } from '../data'
import { FlipdLink, flipdHref } from './links'

interface PickField { name?: unknown; photo?: unknown; tag?: unknown }
interface FrameField { photo?: unknown; alt?: unknown; caption?: unknown }
interface StepField { title?: unknown; body?: unknown }

const norm = (s: string) => s.trim().toLowerCase().replace(/\s+/g, ' ')

function clampCount(v: unknown, lo: number, hi: number, dflt: number): number {
  const n = typeof v === 'number' ? v : Number(v)
  return Number.isFinite(n) ? Math.min(hi, Math.max(lo, Math.round(n))) : dflt
}

/** A photo, or the designed tile that holds its place. */
function Frame({ src, alt, label, className }: { src: string; alt: string; label: string; className?: string }) {
  return (
    <div className={`flipd-frame${src ? '' : ' flipd-frame--empty'}${className ? ` ${className}` : ''}`}>
      {src
        // eslint-disable-next-line @next/next/no-img-element
        ? <img src={src} alt={alt} loading="lazy" decoding="async" />
        : label
          ? <span className="flipd-frame-label" aria-hidden="true">{label}</span>
          // No caption to carry the tile (a dish card: its name is printed right under it) → the badge.
          // eslint-disable-next-line @next/next/no-img-element
          : <img className="flipd-frame-badge" src="/brand/flipd-badge.png" alt="" aria-hidden="true" width={760} height={760} loading="lazy" decoding="async" />}
    </div>
  )
}

export async function FlipdLineup({ fields, ctx }: SectionProps) {
  const slug = ctx.concept?.slug ?? 'flipd'
  const brandName = formatBrandName(ctx.concept?.name ?? slug)
  const count = clampCount(fields.count, 2, 12, 6)
  const picks = list<PickField>(fields.picks)
  const cardCta = str(fields.cardCta).trim()
  const all = link(fields.allLink)
  const allTo = all.text ? flipdHref(all.href, ctx, '@menu') : null
  const orderTo = flipdHref('@order', ctx)

  // Categories left out of the automatic fill (drinks, by default). A dish the owner names is shown regardless.
  const skip = new Set(str(fields.skipCategories).split(',').map(norm).filter(Boolean))
  const categories = await fetchBrandMenu(slug)
  const items: Array<MenuItem & { category: string }> = categories.flatMap((c) =>
    (c.items ?? []).map((i) => ({ ...i, category: c.name })))
  const byName = new Map(items.map((i) => [norm(i.name), i]))

  // The owner's picks first (by dish name, in their order), then the menu's own order — on-sale dishes with a
  // photo ahead of the rest.
  const chosen: Array<{ item: MenuItem & { category: string }; photo: string; tag: string }> = []
  const used = new Set<string>()
  for (const p of picks) {
    const item = byName.get(norm(str(p.name)))
    if (!item || used.has(item.id)) continue
    used.add(item.id)
    chosen.push({ item, photo: safeSrc(p.photo), tag: str(p.tag).trim() })
  }
  const rest = items
    .filter((i) => !used.has(i.id) && i.isAvailable !== false && !skip.has(norm(i.category)))
    .sort((a, b) => Number(!!b.imageUrl) - Number(!!a.imageUrl))
  for (const item of rest) {
    if (chosen.length >= count) break
    chosen.push({ item, photo: '', tag: '' })
  }
  const shown = chosen.slice(0, count)
  // Nothing on the menu yet: say nothing rather than print an empty heading.
  if (shown.length === 0) return null

  return (
    <div className="flipd-page">
      <section className="flipd-lineup">
        <div className="flipd-lineup-head">
          <div>
            {str(fields.eyebrow) && <span className="flipd-eyebrow">{str(fields.eyebrow)}</span>}
            {str(fields.headline) && <h2 className="flipd-display flipd-lineup-title">{str(fields.headline)}</h2>}
          </div>
          {allTo && <FlipdLink to={allTo} className="flipd-btn flipd-btn-ghost">{all.text}</FlipdLink>}
        </div>

        <ul className="flipd-lineup-grid">
          {shown.map(({ item, photo, tag }) => {
            const src = photo || safeSrc(item.imageUrl)
            const soldOut = item.isAvailable === false
            return (
              <li key={item.id} className="flipd-card">
                <Frame src={src} alt={`${item.name} — ${brandName}`} label="" className="flipd-card-photo" />
                {(tag || soldOut) && <span className="flipd-card-tag">{soldOut ? str(fields.soldOut) || 'Sold out' : tag}</span>}
                <div className="flipd-card-body">
                  <h3 className="flipd-card-name">{item.name}</h3>
                  {item.description && <p className="flipd-card-line">{item.description}</p>}
                  <div className="flipd-card-foot">
                    <span className="flipd-card-price">{pkr(item.priceCents)}</span>
                    {cardCta && orderTo && !soldOut && (
                      <FlipdLink to={orderTo} className="flipd-card-cta">{cardCta}<span className="sr-only">: {item.name}</span></FlipdLink>
                    )}
                  </div>
                </div>
              </li>
            )
          })}
        </ul>
      </section>
    </div>
  )
}

export function FlipdGallery({ fields, ctx }: SectionProps) {
  const brandName = formatBrandName(ctx.concept?.name ?? 'flipd')
  const frames = list<FrameField>(fields.frames).slice(0, 5)
  if (frames.length === 0) return null
  const cta = link(fields.cta)
  const ctaTo = cta.text ? flipdHref(cta.href, ctx, '@order') : null
  return (
    <div className="flipd-page">
      <section className="flipd-gallery">
        {(str(fields.eyebrow) || str(fields.headline)) && (
          <div className="flipd-gallery-head">
            {str(fields.eyebrow) && <span className="flipd-eyebrow">{str(fields.eyebrow)}</span>}
            {str(fields.headline) && <h2 className="flipd-display flipd-lineup-title">{str(fields.headline)}</h2>}
          </div>
        )}
        <div className={`flipd-gallery-grid flipd-gallery-grid--${frames.length}`}>
          {frames.map((f, i) => {
            const caption = str(f.caption).trim()
            const src = safeSrc(f.photo)
            return (
              <figure key={i} className="flipd-gallery-item">
                <Frame src={src} alt={str(f.alt).trim() || caption || brandName} label={caption || brandName} />
                {/* On a photo the caption is a chip over it; on an empty tile the caption IS the tile. */}
                {src && caption && <figcaption className="flipd-gallery-cap">{caption}</figcaption>}
              </figure>
            )
          })}
        </div>
        {ctaTo && (
          <div className="flipd-gallery-cta">
            <FlipdLink to={ctaTo} className="flipd-btn">{cta.text}</FlipdLink>
          </div>
        )}
      </section>
    </div>
  )
}

export function FlipdHow({ fields, ctx }: SectionProps) {
  const steps = list<StepField>(fields.steps).slice(0, 4)
  if (steps.length === 0) return null
  const cta = link(fields.cta)
  const ctaTo = cta.text ? flipdHref(cta.href, ctx, '@order') : null
  return (
    <div className="flipd-page">
      <section className="flipd-how">
        <div className="flipd-how-inner">
          {str(fields.headline) && <h2 className="flipd-display flipd-how-title">{str(fields.headline)}</h2>}
          <ol className="flipd-how-steps">
            {steps.map((s, i) => (
              <li key={i}>
                <span className="flipd-how-no" aria-hidden="true">{i + 1}</span>
                <h3 className="flipd-how-step">{str(s.title)}</h3>
                {str(s.body) && <p className="flipd-how-body">{str(s.body)}</p>}
              </li>
            ))}
          </ol>
          {ctaTo && <FlipdLink to={ctaTo} className="flipd-btn flipd-how-cta">{cta.text}</FlipdLink>}
        </div>
      </section>
    </div>
  )
}
