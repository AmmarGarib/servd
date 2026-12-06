'use client'
import { useState, type ReactNode } from 'react'
import Link from 'next/link'
import { ArrowLeft, BarChart3, CalendarCheck, ChevronDown, ChevronUp, FileText, Landmark, LayoutDashboard, Receipt, Search, ShoppingBag, Tag, Timer, Truck, UtensilsCrossed, X } from 'lucide-react'
import { useAuthStore } from '../../../store/auth'
import { useIsManager } from '../managerRole'
import { usePermissions } from '../../../hooks/useCan'
import { canOpenPath } from '../../../lib/moduleCatalog'

export type StartAction = 'dine_in' | 'delivery' | 'no_charge' | 'summary' | 'tickets' | 'takeaway' | 'sales_report' | 'city_ledger'

interface Entry { id: StartAction | 'shift' | 'back' | 'waiter' | 'day_close' | 'dashboard'; label: string; icon: ReactNode; href?: string; badge?: number }

// The till's start menu (owner's flow, step 1): ORDERING · MANAGER · OTHER.
// Takeaway / Pickup sits right after Dine In (owner, 2026-11-13: "Add takeaway tab right after dine in").
export function StartMenu({ onPick, ticketCount, active, onClose }: {
  onPick: (a: StartAction) => void
  ticketCount: number
  active?: StartAction | null
  /** Overlay mode (opened with the menu button): shows the close button. */
  onClose?: () => void
}) {
  const [q, setQ] = useState('')
  const [open, setOpen] = useState({ ordering: true, manager: true, other: false })
  // Sales report: the report readers (managers, finance, procurement — reports/routes.ts REPORT_READERS).
  const isManager = useIsManager()
  const role = useAuthStore((st) => st.user?.role ?? null)
  const seesSales = isManager || role === 'finance' || role === 'procurement'

  const ordering: Entry[] = [
    { id: 'dine_in', label: 'Dine In', icon: <UtensilsCrossed size={18} aria-hidden="true" /> },
    { id: 'takeaway', label: 'Takeaway / Pickup', icon: <ShoppingBag size={18} aria-hidden="true" /> },
    { id: 'delivery', label: 'Delivery', icon: <Truck size={18} aria-hidden="true" /> },
    { id: 'no_charge', label: 'No Charge', icon: <Tag size={18} aria-hidden="true" /> },
    { id: 'summary', label: 'Order Summary', icon: <FileText size={18} aria-hidden="true" /> },
    { id: 'city_ledger', label: 'City Ledger', icon: <Landmark size={18} aria-hidden="true" /> },
  ]
  // MANAGER (owner, 2026-10-22): Day Close, Dashboard, Reports, Shift Manager — each the existing page,
  // shown only when the login may open it (the page guard and the API decide; this only hides dead links).
  const me = usePermissions().data
  const opens = (href: string) => !!me && canOpenPath(href, me.role, me.modules ?? [])
  const manager: Entry[] = [
    ...(opens('/finance/night-audit') ? [{ id: 'day_close' as const, label: 'Day Close', icon: <CalendarCheck size={18} aria-hidden="true" />, href: '/finance/night-audit' }] : []),
    ...(opens('/dashboard/operations') ? [{ id: 'dashboard' as const, label: 'Dashboard', icon: <LayoutDashboard size={18} aria-hidden="true" />, href: '/dashboard/operations' }] : []),
    ...(seesSales ? [{ id: 'sales_report' as const, label: 'Reports', icon: <BarChart3 size={18} aria-hidden="true" /> }] : []),
    { id: 'shift', label: 'Shift Manager', icon: <Timer size={18} aria-hidden="true" />, href: '/pos/shift' },
  ]
  const other: Entry[] = [
    { id: 'waiter', label: 'Waiter ordering', icon: <Receipt size={18} aria-hidden="true" />, href: '/pos/waiter' },
    { id: 'back', label: 'Back to admin', icon: <ArrowLeft size={18} aria-hidden="true" />, href: '/w' },
  ]

  const needle = q.trim().toLowerCase()
  const match = (e: Entry) => !needle || e.label.toLowerCase().includes(needle)

  function row(e: Entry) {
    const cls = `flex min-h-12 w-full items-center gap-3 rounded-lg px-3 text-left text-base font-semibold transition-colors ${
      active && e.id === active ? 'bg-kds-green/20 text-kds-green' : 'text-kds-text hover:bg-kds-border/60'
    }`
    const inner = (
      <>
        <span className="text-kds-subtext" aria-hidden="true">{e.icon}</span>
        <span className="flex-1">{e.label}</span>
        {!!e.badge && <span className="rounded-full bg-kds-amber px-2 text-xs font-black text-primary-on">{e.badge}</span>}
      </>
    )
    return e.href
      ? <Link key={e.id} href={e.href} className={cls}>{inner}</Link>
      : <button key={e.id} type="button" onClick={() => onPick(e.id as StartAction)} className={cls}>{inner}</button>
  }

  function section(key: 'ordering' | 'manager' | 'other', title: string, entries: Entry[]) {
    const shown = entries.filter(match)
    if (needle && shown.length === 0) return null
    const isOpen = needle ? true : open[key]
    return (
      <section key={key} className="border-t border-kds-border pt-1">
        <button type="button" aria-expanded={isOpen} onClick={() => setOpen((o) => ({ ...o, [key]: !o[key] }))}
          className="flex min-h-11 w-full items-center justify-between px-3 text-xs font-bold uppercase tracking-wider text-kds-subtext">
          {title}
          {isOpen ? <ChevronUp size={16} aria-hidden="true" /> : <ChevronDown size={16} aria-hidden="true" />}
        </button>
        {isOpen && <div className="space-y-1 pb-2">{shown.map(row)}</div>}
      </section>
    )
  }

  return (
    <nav aria-label="Till menu" className="flex h-full w-full flex-col bg-kds-card">
      <div className="flex min-h-14 shrink-0 items-center gap-1 border-b border-kds-border pl-3 pr-1">
        {onClose && (
          <button type="button" data-dialog-close onClick={onClose} aria-label="Close menu"
            className="flex h-11 w-11 shrink-0 items-center justify-center text-kds-subtext hover:text-kds-text"><X size={20} aria-hidden="true" /></button>
        )}
        <h2 className="text-lg font-bold text-kds-text">Till menu</h2>
      </div>
      <div className="shrink-0 p-3">
        <label className="relative block">
          <span className="sr-only">Search the menu</span>
          <Search size={16} aria-hidden="true" className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-kds-subtext" />
          <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search"
            className="min-h-11 w-full rounded-lg border border-kds-border bg-kds-bg pl-9 pr-3 text-base text-kds-text placeholder:text-kds-subtext focus:border-kds-green focus:outline-none" />
        </label>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto px-2 pb-4">
        {section('ordering', 'Ordering', ordering)}
        {section('manager', 'Manager', manager)}
        {section('other', 'Other', other)}
      </div>
    </nav>
  )
}
