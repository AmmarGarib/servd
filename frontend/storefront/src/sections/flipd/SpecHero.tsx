'use client'
// flipd.specHero — the drop (owner, 2026-12-06: "thru the scroll the burger needs to appear, then go down with the
// scroll and then when it reaches the bottom … it hits the ground, creates an impact and bounces all the elements and
// puts them in closer than the original logo, more so to have it look like an assembled burger instead of logo").
//
// Two clocks, on purpose:
//   1. THE FALL follows the scroll. useScrollProgress writes --scroll-progress on the section and CSS moves the stage
//      off it, so scrolling never re-renders React. The burger falls in its LOGO form: the parts spaced apart, as on
//      the badge.
//   2. THE LANDING runs on real time. A bounce tied to the scroll plays in slow motion for a slow scroller and
//      backwards for anyone scrolling up, which never reads as weight. So the moment the fall reaches the ground
//      (`past`, one re-render) the stage gets `is-landed` and keyframes take over: the stack slams shut, every part
//      bounces on its own (the higher the part, the higher the hop), and it settles tighter than the logo — an
//      assembled burger. Scrolling back above the line lifts it off again, spaced.
//
// The copy and the Order button are on screen from the first frame: a visitor never has to scroll to order.

import { useEffect, useLayoutEffect, useState, type CSSProperties } from 'react'
import { useScrollProgress } from '../../components/kinetic/motionHooks'
import { formatBrandName } from '../../lib/concept'
import type { SectionProps } from '../types'
import { safeSrc, str, link, list } from '../safe'
import { fill } from '../brand/util'
import { FlipdLink, flipdHref } from './links'

interface PartField {
  no?: unknown; name?: unknown; spec?: unknown; image?: unknown
  width?: unknown; side?: unknown; flip?: unknown
}

/**
 * The bundled part drawings' own pixel sizes. Given to the <img> as width/height so the browser reserves each slot
 * before the file arrives, and used to work out how tall the stack is (the fall is measured against it). An owner's
 * upload is of unknown shape, so it gets a typical part's ratio.
 */
const BUNDLED_PART_SIZE: Record<string, { width: number; height: number }> = {
  '/brand/parts/crown.png':   { width: 918,  height: 312 },
  '/brand/parts/lettuce.png': { width: 993,  height: 201 },
  '/brand/parts/wing.png':    { width: 1038, height: 144 },
  '/brand/parts/patty.png':   { width: 834,  height: 147 },
  '/brand/parts/heel.png':    { width: 894,  height: 186 },
}
const UPLOAD_PART_RATIO = 'auto 5 / 1'
const UPLOAD_RATIO = 1 / 5
const MAX_PARTS = 5

/**
 * A SHORT scroll starts it; the rest plays by itself (owner, 2026-12-06: "make the scroll shorter … make the rest of
 * the animation auto"). The burger follows the scroll for the first part of the way down (up to TRIGGER of the pinned
 * scroll, by which point it has fallen REACH of the way); from there it drops and lands on real time, once.
 */
const TRIGGER = 0.35
const REACH = 0.3
/** The gap between parts while it falls (the logo's spacing) and how far they overlap once assembled, × the width. */
const GAP = 0.085
const TIGHT = 0.05

// The impact marks struck off the ground line, as angles off the vertical.
const TICKS = [-74, -56, -38, -20, 20, 38, 56, 74]

function clampWidth(v: unknown): number {
  const n = typeof v === 'number' ? v : Number(v)
  return Number.isFinite(n) && n > 0 ? Math.min(1, Math.max(0.1, n)) : 1
}

export function FlipdSpecHeroSection({ fields, ctx }: SectionProps) {
  const { ref, past } = useScrollProgress<HTMLElement>({ liveAt: TRIGGER })
  // Once it has landed it stays landed: scrolling back up never replays or rewinds it.
  const [landed, setLanded] = useState(false)
  useEffect(() => { if (past) setLanded(true) }, [past])
  // Then the hero is ONE screen and the page moves a section per scroll (owner, 2026-12-06: "have it end … as a
  // section, then go to next section on next scrolling"). The spare scroll that started the drop is given back in the
  // same frame (the pin was stuck to the top, so nothing moves on screen), and section snapping switches on.
  useLayoutEffect(() => {
    if (!landed) return
    const el = ref.current
    if (el && el.getBoundingClientRect().top > -el.offsetHeight) window.scrollTo(0, Math.max(0, window.scrollY + el.getBoundingClientRect().top))
    document.documentElement.classList.add('flipd-snap')
    // Touch swipes follow the CSS snap points. A mouse wheel or trackpad moves too little per notch to cross one, so
    // one wheel gesture = one section here. A section taller than the screen scrolls normally until its edge.
    let locked = false
    let timer = 0
    function onWheel(e: WheelEvent) {
      if (e.ctrlKey || Math.abs(e.deltaY) < 4 || window.matchMedia('(prefers-reduced-motion: reduce)').matches) return
      const stops = Array.from(document.querySelectorAll<HTMLElement>('.flipd-page:not(.flipd-page--strip), footer'))
      const vh = window.innerHeight
      let i = 0
      stops.forEach((el, k) => { if (el.getBoundingClientRect().top <= vh * 0.5) i = k })
      const cur = stops[i]
      if (!cur) return
      const r = cur.getBoundingClientRect()
      const dir = e.deltaY > 0 ? 1 : -1
      if (dir > 0 ? r.bottom > vh + 4 : r.top < -4) return   // still inside a tall section
      const next = stops[i + dir]
      if (!next) return
      e.preventDefault()
      if (locked) return
      locked = true
      // Clear of the fixed header (the same 64px as scroll-margin-top in globals.css); the hero sits under it.
      const lead = next.querySelector('.flipd-spec') ? 0 : 64
      window.scrollTo({ top: window.scrollY + next.getBoundingClientRect().top - lead, behavior: 'smooth' })
      timer = window.setTimeout(() => { locked = false }, 850)
    }
    window.addEventListener('wheel', onWheel, { passive: false })
    return () => {
      window.removeEventListener('wheel', onWheel)
      window.clearTimeout(timer)
      document.documentElement.classList.remove('flipd-snap')
    }
  }, [landed, ref])

  const brandName = formatBrandName(ctx.concept?.name ?? 'flipd')
  const mark = str(fields.mark).trim() || brandName
  // The page's one h1, as hidden text: the visible headline is display copy.
  const heading = fill(fields.headingText, ctx, brandName).trim() || mark
  const ariaLabel = str(fields.ariaLabel).trim() || `${brandName} burgers`
  const headline = str(fields.headline).trim()
  const tagline = str(fields.tagline).trim()
  const eyebrow = str(fields.titleLeft).trim()
  const primary = link(fields.primary)
  const secondary = link(fields.secondary)
  const primaryTo = primary.text ? flipdHref(primary.href, ctx) : null
  const secondaryTo = secondary.text ? flipdHref(secondary.href, ctx) : null

  const raw = list<PartField>(fields.parts).slice(0, MAX_PARTS)
  const n = raw.length
  const parts = raw.map((p, i) => {
    const src = safeSrc(p.image)
    const size = BUNDLED_PART_SIZE[src]
    const w = clampWidth(p.width)
    return {
      no: str(p.no), name: str(p.name), spec: str(p.spec), src, size, w,
      side: p.side === 'right' ? 'right' : 'left',
      flip: p.flip === true,
      j: n - 1 - i,   // 0 = the bottom part
      h: w * (size ? size.height / size.width : UPLOAD_RATIO),   // its height × the stage width
    }
  })
  // The stack's height while it falls (spaced), × the stage width: the fall is "the room above it".
  const stack = parts.reduce((s, p) => s + p.h, 0) + Math.max(0, n - 1) * (GAP - TIGHT)

  // 0 at the top, 1 on the ground. A touch of acceleration, but it still "goes down with the scroll".
  // Fixed once it lets go, so the drop starts from where the scroll left it.
  const f = landed ? String(REACH) : `max(0, min(${REACH}, var(--scroll-progress, 0) * ${(REACH / TRIGGER).toFixed(4)}))`

  return (
    <div className="flipd-page">
      <section ref={ref} className={`flipd-spec${landed ? ' is-done' : ''}`} aria-label={ariaLabel}>
        <h1 className="sr-only">{heading}</h1>
        <div className={`flipd-spec-pin${landed ? ' is-landed' : ''}`}>

          <div className="flipd-spec-copy">
            {eyebrow && <span className="flipd-eyebrow">{eyebrow}</span>}
            {/* Display copy; the h1 above carries the page's name for readers and search. */}
            {headline && <p className="flipd-spec-headline">{headline}</p>}
            {tagline && <p className="flipd-spec-tagline">{tagline}</p>}
            {(primaryTo || secondaryTo) && (
              <div className="flipd-spec-cta">
                {primaryTo && <FlipdLink to={primaryTo} className="flipd-btn">{primary.text}</FlipdLink>}
                {secondaryTo && <FlipdLink to={secondaryTo} className="flipd-btn flipd-btn-ghost">{secondary.text}</FlipdLink>}
              </div>
            )}
          </div>

          <div className="flipd-spec-field">
            <div
              className="flipd-spec-stage"
              style={{
                ['--f' as string]: f,
                ['--stack' as string]: stack.toFixed(4),
                ['--gap' as string]: GAP,
                ['--tight' as string]: TIGHT,
              } as CSSProperties}
            >
              {parts.map((part, i) => (
                <div
                  key={`${part.no}-${i}`}
                  className={`flipd-spec-part flipd-spec-part--${part.side}`}
                  style={{
                    ['--j' as string]: part.j,
                    ['--w' as string]: `${(part.w * 100).toFixed(1)}%`,
                    // Upper layers paint over lower ones.
                    zIndex: parts.length - i,
                  } as CSSProperties}
                >
                  <div className="flipd-spec-callout" aria-hidden>
                    <span className="flipd-spec-lead" />
                    <span className="flipd-spec-text">
                      <span className="flipd-spec-name">{part.name}</span>
                      <span className="flipd-spec-sub">{part.spec}</span>
                    </span>
                  </div>

                  {/* The flip lives here rather than on the part, so the callout beside it stays the right way up. */}
                  <div className="flipd-spec-art" style={{ ['--flip' as string]: part.flip ? '180deg' : '0deg' } as CSSProperties}>
                    {part.src && (
                      // eslint-disable-next-line @next/next/no-img-element
                      <img
                        src={part.src}
                        alt=""
                        aria-hidden="true"
                        {...(part.size
                          ? { width: part.size.width, height: part.size.height }
                          : { style: { aspectRatio: UPLOAD_PART_RATIO } })}
                      />
                    )}
                  </div>
                </div>
              ))}
            </div>

            <div className="flipd-spec-ground" style={{ ['--f' as string]: f } as CSSProperties} aria-hidden>
              <span className="flipd-spec-shadow" />
              <span className="flipd-spec-groundrule" />
              {TICKS.map((a) => (
                <span key={a} className="flipd-spec-tick" style={{ ['--a' as string]: `${a}deg` } as CSSProperties} />
              ))}
            </div>
          </div>

          {str(fields.hint) && <span className="flipd-spec-hint" aria-hidden>{str(fields.hint)}</span>}
        </div>
      </section>

      {/* The written build: the accessible copy of the drawing (the callouts are aria-hidden). Never shown. */}
      <ol className="flipd-spec-list">
        {[...parts].reverse().map((p, i) => (
          <li key={`${p.no}-${i}`}>
            <span>{p.name}</span> <span>{p.spec}</span>
          </li>
        ))}
      </ol>
    </div>
  )
}
