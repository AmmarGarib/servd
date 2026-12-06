'use client'
// Approvals — the ONE inbox (owner decision D3, 2026-10-11).
//
// Everything waiting on the signed-in person, from every module, with a count
// per type: new logins, website changes, purchase orders over the limit,
// recipes, HR requests, payroll, tip pools, stock transfers. GET /approvals
// (backend modules/approvals) reads each module's own queue as this login, so
// only what they can act on is listed, for the companies in view.
//
// Nothing is approved here by a second engine: each button calls the module's
// EXISTING route (the item carries method + path), and that route's own guard
// decides. HR requests open in the HR record view (overtime hours, swaps) —
// this page replaces "My approvals" (/hr/approvals now redirects here).
// Bulk (owner, 2026-10-22): tick items (or "Select all") and "Approve
// selected" — HR requests in one call per company to /hr/records/decide-many,
// everything else through its own approve route; items that need input are
// never in a bulk approve.

import { Suspense, useMemo, useState } from 'react'
import Link from 'next/link'
import { useSearchParams } from 'next/navigation'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { api } from '../../../lib/api'
import type { HrFormat, HrRecord } from '../../../lib/hr'
import { Modal, useHrLookups, useHrOrg } from '../../../components/hr/HrShell'
import { RecordDetail } from '../../../components/hr/RecordDetail'
import { PENDING_LAYOUTS_KEY } from '../../../components/storefront/ApprovalsPanel'
import { ApprovalActionDialog } from '../../../components/approvals/ApprovalActionDialog'
import { DecidedByMe } from '../../../components/approvals/DecidedByMe'
import { SentByMe } from '../../../components/approvals/SentByMe'
import { MyPoTasksCard } from '../../../components/procurement/MyPoTasksCard'
import { JournalRequestDiff } from '../../accounting/journal/JournalRequestDiff'
import {
  APPROVALS_INBOX_KEY, APPROVALS_ROOT, useHeadOffices,
  type ApprovalAction as Action, type ApprovalHandedOverTo, type ApprovalSectionId, type ApprovalSectionSummary, type ApprovalTypeSummary,
} from '../approvalsData'
import { useAuthStore } from '../../../store/auth'
import { useConfirm } from '../../../components/ui/ConfirmDialog'
import { Select } from '../../../components/ui/Select'
import { CompactEmptyState } from '../../../components/ui/CompactEmptyState'
import { writeViewAll } from '../../../components/ui/TenantSwitcher'

interface Item {
  type: string
  id: string
  tenantId: string | null
  companyName?: string | null
  title: string
  subtitle?: string | null
  facts: Array<{ label: string; value: string }>
  amountCents?: number | null
  waitingSince: string | null
  link: string | null
  actions: Action[]
  record?: HrRecord & { format: HrFormat; sectionTitle: string; employee?: { fullName: string } | null }
  section?: ApprovalSectionId
  viaHeadOfficeId?: string | null
  /** Sent by the API when it can name the head office (delegates cannot read /head-offices). */
  viaHeadOfficeName?: string | null
  handedOverTo?: ApprovalHandedOverTo
}
interface ApprovalInbox {
  total: number; elsewhere?: number; types: ApprovalTypeSummary[]; items: Item[]
  sections?: ApprovalSectionSummary[]; handedOver?: number; handedOverItems?: Item[]
}

const card = { background: 'var(--surface)', border: '1px solid var(--border)' }

function waited(iso: string | null): string {
  if (!iso) return ''
  const ms = Date.now() - new Date(iso).getTime()
  if (Number.isNaN(ms)) return ''
  const h = Math.floor(ms / 3_600_000)
  if (h < 1) return 'just now'
  if (h < 24) return `${h}h waiting`
  const d = Math.floor(h / 24)
  return `${d} day${d === 1 ? '' : 's'} waiting`
}

/** The approve button an item can take in bulk: one click, nothing to type or
 *  pick, not disabled, and never a loan (its last approval pays it out). */
function bulkApprove(i: Item): Action | null {
  const a = i.actions.find((x) => x.kind === 'approve')
  if (!a || a.disabledReason || a.classification || (a.options?.length ?? 0) > 0 || a.input?.required) return null
  if (i.type === 'hr_request' && i.record?.section === 'loan') return null
  return a
}
const keyOf = (i: { type: string; id: string }) => `${i.type}:${i.id}`

interface BulkResult { decided: number; failed: Array<{ title: string; message: string }> }

/** Approve many (owner, 2026-10-22: "It should go for approval in bulk, not
 *  individually"). HR requests go in one call per company to
 *  /hr/records/decide-many, which decides each record with the single route's
 *  own rules; every other type calls its own approve route, one by one. */
async function approveMany(rows: Item[]): Promise<BulkResult> {
  const out: BulkResult = { decided: 0, failed: [] }
  const hr = rows.filter((r) => r.type === 'hr_request' && r.record)
  const byCompany = new Map<string, Item[]>()
  for (const r of hr) byCompany.set(r.tenantId ?? '', [...(byCompany.get(r.tenantId ?? '') ?? []), r])
  for (const [tenantId, list] of byCompany) {
    for (let k = 0; k < list.length; k += 200) {
      const chunk = list.slice(k, k + 200)
      try {
        const r = await api.post<{ decided: number; results: Array<{ id: string; ok: boolean; message?: string }> }>('/hr/records/decide-many',
          { decision: 'approved', items: chunk.map((i) => ({ section: i.record!.section, id: i.id })) }, tenantId ? { tenantId } : undefined)
        out.decided += r.decided
        for (const x of r.results) if (!x.ok) out.failed.push({ title: chunk.find((i) => i.id === x.id)?.title ?? x.id, message: x.message ?? 'Not approved' })
      } catch (e) {
        for (const i of chunk) out.failed.push({ title: i.title, message: (e as Error).message })
      }
    }
  }
  for (const i of rows.filter((r) => !(r.type === 'hr_request' && r.record))) {
    const a = bulkApprove(i)
    if (!a) continue
    try {
      const extra = i.tenantId ? { tenantId: i.tenantId } : undefined
      await (a.method === 'PATCH' ? api.patch(a.path, a.body, extra) : api.post(a.path, a.body, extra))
      out.decided += 1
    } catch (e) {
      out.failed.push({ title: i.title, message: (e as Error).message })
    }
  }
  return out
}

export default function ApprovalsPage() {
  return (
    <Suspense fallback={<div className="p-8 text-sm text-white/40">Loading…</div>}>
      <ApprovalsInbox />
    </Suspense>
  )
}

function ApprovalsInbox() {
  const params = useSearchParams()
  const [filter, setFilter] = useState<string>(params?.get('type') ?? 'all')
  const [openHr, setOpenHr] = useState<Item | null>(null)
  const [doneMsg, setDoneMsg] = useState<string | null>(null)
  const [selected, setSelected] = useState<Set<string>>(new Set())
  const [bulkFailed, setBulkFailed] = useState<BulkResult['failed']>([])
  const qc = useQueryClient()
  const confirmBulk = useConfirm()

  const { data, isLoading, error } = useQuery({
    queryKey: APPROVALS_INBOX_KEY,
    queryFn: () => api.get<ApprovalInbox>('/approvals'),
    refetchInterval: 60_000,
  })

  const isCeo = useAuthStore((st) => st.isRole('admin'))
  const { data: offices = [] } = useHeadOffices(isCeo)
  const hoName = (id?: string | null) => id ? (offices.find((o) => o.id === id)?.name ?? null) : null
  const [section, setSection] = useState<string>('all')
  const [showHanded, setShowHanded] = useState(false)

  const sections = data?.sections ?? []
  // Section tabs only matter when there is more than one section or a hand-over.
  const showTabs = sections.length > 1 || (data?.handedOver ?? 0) > 0
  const inSection = (i: { type: string; section?: string }) =>
    section === 'all' || (i.section ?? data?.types.find((t) => t.type === i.type)?.section) === section
  const allTypes = data?.types ?? []
  // The single drop-down's value: a type, else a workspace, else everything.
  const pick = filter !== 'all' ? `t:${filter}` : section !== 'all' ? `s:${section}` : 'all'
  const onPick = (v: string) => {
    if (v.startsWith('t:')) { setSection('all'); setFilter(v.slice(2)) }
    else if (v.startsWith('s:')) { setSection(v.slice(2)); setFilter('all') }
    else { setSection('all'); setFilter('all') }
  }
  const items = useMemo(
    () => (data?.items ?? []).filter((i) => inSection(i) && (filter === 'all' || i.type === filter)),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [data, filter, section],
  )
  const handedItems = (data?.handedOverItems ?? []).filter((i) => inSection(i))
  const groups = useMemo(() => {
    const m = new Map<string, Item[]>()
    for (const i of items) m.set(i.type, [...(m.get(i.type) ?? []), i])
    return [...m.entries()]
  }, [items])
  const companies = new Set([...(data?.items ?? []), ...(data?.handedOverItems ?? [])].map((i) => i.tenantId).filter(Boolean))
  const showCompany = companies.size > 1
  const typeLabel = (t: string) => data?.types.find((x) => x.type === t)?.label ?? t
  // Only what is on screen and can be approved in bulk counts as selected.
  const chosen = items.filter((i) => selected.has(keyOf(i)) && bulkApprove(i))
  const toggle = (rows: Item[], on: boolean) => setSelected((prev) => {
    const next = new Set(prev)
    for (const r of rows) if (bulkApprove(r)) { if (on) next.add(keyOf(r)); else next.delete(keyOf(r)) }
    return next
  })
  const bulk = useMutation({
    mutationFn: (rows: Item[]) => approveMany(rows),
    onSuccess: (r) => {
      setSelected(new Set())
      setBulkFailed(r.failed)
      setDoneMsg(`Approved ${r.decided}${r.failed.length ? ` · ${r.failed.length} could not be approved (listed below)` : ''}`)
      refresh()
    },
  })
  function approveSelected() {
    const rows = chosen
    if (rows.length === 0) return
    const overtime = rows.some((r) => r.record?.section === 'overtime')
    void confirmBulk({
      title: `Approve ${rows.length} request${rows.length === 1 ? '' : 's'}?`,
      body: `Each one is approved exactly as its own Approve button would.${overtime ? ' Overtime is approved at the hours claimed.' : ''}`,
      confirmLabel: `Approve ${rows.length}`,
    }).then((ok) => { if (ok) bulk.mutate(rows) })
  }

  function refresh() {
    // The inbox, its badge, and the module queues that share a cache key.
    void qc.invalidateQueries({ queryKey: [APPROVALS_ROOT] })
    void qc.invalidateQueries({ queryKey: ['staff', 'pending'] })
    void qc.invalidateQueries({ queryKey: PENDING_LAYOUTS_KEY })
    void qc.invalidateQueries({ queryKey: ['hr-team'] })
    void qc.invalidateQueries({ queryKey: ['hr-approvals'] })
  }

  return (
    <div className="px-4 sm:px-6 py-6 max-w-6xl mx-auto">
      <p className="text-[11px] font-bold uppercase tracking-wider text-success">CEO</p>
      <h1 className="text-2xl sm:text-3xl font-black text-white/90">Approvals</h1>
      <p className="text-sm text-white/50 mt-1 max-w-3xl">
        Everything waiting on you, from every module. Each item stays in its own module — approving here does
        exactly what the module&rsquo;s own screen does, and the module still checks who you are.
      </p>

      {isCeo && (
        <Link href="/ceo/approvals/hand-over" className="inline-block mt-2 text-xs font-bold hover:underline" style={{ color: 'var(--erp-primary-ink)' }}>
          Hand over approvals to head office →
        </Link>
      )}

      {/* ONE filter (owner U9c, 2026-10-26): All, then workspaces, then types, each with its count. */}
      <div className="mt-5 max-w-md">
        <label className="block">
          <span className="text-[11px] font-black uppercase tracking-wider text-white/45">Show</span>
          <Select className="s-input mt-1 w-full" aria-label="Filter approvals" value={pick}
            onChange={(e) => onPick(e.target.value)}>
            <option value="all">{`All (${data?.total ?? 0})`}</option>
            {showTabs && (
              <optgroup label="Workspace">
                {sections.filter((sc) => sc.count > 0 || section === sc.id).map((sc) => (
                  <option key={sc.id} value={`s:${sc.id}`}>{`${sc.id === 'ceo' ? 'CEO only' : sc.title} (${sc.count})`}</option>
                ))}
              </optgroup>
            )}
            <optgroup label="Type">
              {allTypes.filter((t) => t.count > 0 || t.error || filter === t.type).map((t) => (
                <option key={t.type} value={`t:${t.type}`}>{`${t.label} (${t.error ? '?' : t.count})`}</option>
              ))}
            </optgroup>
          </Select>
        </label>
      </div>
      {/* Purchasing steps that wait on this login (owner, 2026-11-18: operations items "need to hit my approval box … for
          example marking recvd on the grn"): to buy, to confirm what arrived (the CEO: every PO waiting), to fix. */}
      <MyPoTasksCard title="Purchasing — waiting on you" />

      {(() => {
        // Waiting in this login's other companies: counted, not listed.
        const n = filter === 'all' ? (data?.elsewhere ?? 0) : (data?.types.find((x) => x.type === filter)?.elsewhere ?? 0)
        if (n <= 0) return null
        return (
          // Prominent (owner, 2026-11-13): the inbox follows the company picked at the top; this says what waits elsewhere.
          <div className="mt-3 flex flex-wrap items-center justify-between gap-3 rounded-xl px-4 py-3"
            style={{ background: 'color-mix(in srgb, var(--erp-warning) 12%, transparent)', border: '1px solid var(--erp-warning)' }}>
            <p className="text-sm font-semibold text-s-text">{n} more waiting in your other companies.</p>
            <button type="button" onClick={() => { writeViewAll(true); void qc.invalidateQueries() }}
              className="rounded-lg px-3 py-2 text-sm font-bold" style={{ background: 'var(--erp-primary)', color: 'var(--erp-on-primary)' }}>
              Show all companies
            </button>
          </div>
        )
      })()}
      {filter !== 'all' && (() => {
        const t = data?.types.find((x) => x.type === filter)
        if (!t || t.link.startsWith('/ceo/approvals')) return null
        return (
          <Link href={t.link} className="inline-block mt-2 text-xs font-bold hover:underline" style={{ color: 'var(--erp-primary-ink)' }}>
            Open {t.label.toLowerCase()} in its module →
          </Link>
        )
      })()}

      <div className="mt-5 space-y-3">
        <div role="status" aria-live="polite">
          {doneMsg && (
            <p className="rounded-xl px-3 py-2 text-sm font-bold break-words" style={{ background: 'rgb(var(--erp-accent-rgb) / 0.15)', color: 'var(--erp-success)' }}>
              {doneMsg}
            </p>
          )}
          {bulkFailed.length > 0 && (
            <ul className="mt-2 rounded-xl px-3 py-2 text-xs space-y-0.5" style={{ border: '1px solid var(--erp-danger)', color: 'var(--erp-danger)' }}>
              {bulkFailed.slice(0, 20).map((f, k) => <li key={k} className="break-words"><b>{f.title}</b>: {f.message}</li>)}
              {bulkFailed.length > 20 && <li>…and {bulkFailed.length - 20} more</li>}
            </ul>
          )}
        </div>
        {isLoading && <p className="text-sm text-white/40">Loading…</p>}
        {error && <p className="text-sm" style={{ color: 'var(--erp-danger)' }}>Could not load approvals: {(error as Error).message}</p>}
        {!isLoading && !error && (data?.types.length ?? 0) === 0 && (
          <CompactEmptyState message="Nothing for you to approve." detail="Your role signs off none of the approval types, and no request is waiting on you as a manager." />
        )}
        {!isLoading && !error && (data?.types.length ?? 0) > 0 && items.length === 0 && (
          <CompactEmptyState message="Nothing is waiting on you." />
        )}
        {(data?.types ?? []).filter((t) => t.error && (filter === 'all' || filter === t.type)).map((t) => (
          <p key={t.type} className="text-xs" style={{ color: 'var(--erp-warning)' }}>
            {t.label}: the module&rsquo;s queue could not be read just now. <Link href={t.link} className="underline">Open it directly</Link>.
          </p>
        ))}
        {groups.map(([type, rows]) => (
          <section key={type} className="space-y-3">
            {(() => {
              const able = rows.filter((r) => bulkApprove(r))
              const all = able.length > 0 && able.every((r) => selected.has(keyOf(r)))
              return (
                <div className="flex flex-wrap items-center gap-3 pt-1">
                  {(groups.length > 1 || showTabs) && (
                    <h2 className="text-xs font-black uppercase tracking-wider text-white/50">
                      {typeLabel(type)} <span className="text-white/35">{rows.length}</span>
                    </h2>
                  )}
                  {able.length > 1 && (
                    <label className="flex items-center gap-2 text-xs font-bold text-white/70 cursor-pointer">
                      <input type="checkbox" className="h-4 w-4 accent-primary" checked={all} onChange={(e) => toggle(able, e.target.checked)} />
                      Select all {able.length}
                    </label>
                  )}
                </div>
              )
            })()}
            {rows.map((i) => (
              <ItemCard key={`${i.type}:${i.id}`} item={i} typeLabel={typeLabel(i.type)} viaName={i.viaHeadOfficeName ?? hoName(i.viaHeadOfficeId)}
                showCompany={showCompany} onDone={refresh} onDecided={setDoneMsg} onOpenHr={() => setOpenHr(i)}
                selectable={!!bulkApprove(i)} selected={selected.has(keyOf(i))} onSelect={(on) => toggle([i], on)} />
            ))}
          </section>
        ))}
        {handedItems.length > 0 && (
          <div className="rounded-2xl" style={card}>
            <button onClick={() => setShowHanded((v) => !v)} aria-expanded={showHanded}
              className="w-full flex items-center gap-2 px-4 py-3 text-left">
              <span className="text-sm font-black text-white/80">
                {handedLabel(handedItems)}
              </span>
              <span className="rounded-full px-1.5 text-[10px] font-black" style={{ background: 'rgb(var(--fg-rgb) / 0.08)', color: 'rgb(var(--fg-rgb) / 0.6)' }}>{handedItems.length}</span>
              <span className="ml-auto text-xs text-white/45">{showHanded ? 'Hide' : 'Show'}</span>
            </button>
            {showHanded && (
              <div className="px-3 pb-3 space-y-3">
                <p className="text-xs text-white/50 px-1">You can still decide these yourself; the first decision wins.</p>
                {handedItems.map((i) => (
                  <ItemCard key={`h:${i.type}:${i.id}`} item={i} typeLabel={typeLabel(i.type)} viaName={i.viaHeadOfficeName ?? hoName(i.viaHeadOfficeId)}
                    showCompany={showCompany} onDone={refresh} onDecided={setDoneMsg} onOpenHr={() => setOpenHr(i)} />
                ))}
              </div>
            )}
          </div>
        )}
      </div>

      <SentByMe rootKey={APPROVALS_ROOT} />
      <DecidedByMe rootKey={APPROVALS_ROOT} />

      {chosen.length > 0 && (
        <div className="sticky bottom-3 mt-4 rounded-2xl px-4 py-3 flex flex-wrap items-center gap-3 shadow-lg" style={{ ...card, border: '1px solid var(--erp-primary)' }}>
          <span className="text-sm font-black text-white/85">{chosen.length} selected</span>
          <button onClick={approveSelected} disabled={bulk.isPending}
            className="rounded-lg px-5 py-2.5 text-sm font-black disabled:opacity-50" style={{ background: 'var(--erp-primary)', color: 'var(--erp-on-primary)' }}>
            {bulk.isPending ? `Approving ${chosen.length}…` : `Approve ${chosen.length} selected`}
          </button>
          <button onClick={() => setSelected(new Set())} disabled={bulk.isPending} className="text-xs font-bold text-white/60 hover:underline">Clear</button>
        </div>
      )}

      {openHr?.record && <HrRecordModal item={openHr} onClose={() => setOpenHr(null)} onChanged={() => { setOpenHr(null); refresh() }} />}
    </div>
  )
}

function handedLabel(rows: Item[]): string {
  const names = [...new Set(rows.map((r) => r.handedOverTo?.name).filter(Boolean))]
  const ends = rows.map((r) => r.handedOverTo?.endsAt).filter((x): x is string => !!x).sort()
  const who = names.length === 1 ? names[0] : names.length > 1 ? `${names.length} people` : 'a delegate'
  const until = ends.length === rows.filter((r) => r.handedOverTo).length && ends.length > 0
    ? ` until ${new Date(ends[ends.length - 1]!).toLocaleDateString(undefined, { day: 'numeric', month: 'short' })}` : ''
  return `Handed over to ${who}${until}`
}

function doneVerb(a: Action): string {
  return a.kind === 'approve' ? 'Approved' : a.kind === 'return' ? 'Returned' : 'Rejected'
}

function ItemCard({ item, typeLabel, viaName, showCompany, onDone, onDecided, onOpenHr, selectable, selected, onSelect }: {
  item: Item; typeLabel: string; viaName: string | null; showCompany: boolean; onDone: () => void
  onDecided: (msg: string) => void; onOpenHr: () => void
  selectable?: boolean; selected?: boolean; onSelect?: (on: boolean) => void
}) {
  const confirm = useConfirm()
  const [pending, setPending] = useState<Action | null>(null)
  const [err, setErr] = useState<string | null>(null)

  // A button with no input and no tick-boxes is one click; the rest open the dialog.
  const run = useMutation({
    mutationFn: (a: Action) => {
      // Pin the write to the item's company, so "All companies" view never
      // asks which company — the row already has one.
      const extra = item.tenantId ? { tenantId: item.tenantId } : undefined
      return a.method === 'PATCH' ? api.patch(a.path, a.body, extra) : api.post(a.path, a.body, extra)
    },
    onSuccess: (_r, a) => { setErr(null); onDecided(`${doneVerb(a)}: ${item.title}`); onDone() },
    onError: (e: Error) => setErr(e.message),
  })

  function click(a: Action) {
    setErr(null)
    // Buttons that need text or tick-boxes open the dialog, which already
    // shows the confirm text inline. A one-click button with a confirm text has
    // no inline copy, so it asks once, in the shared dialog.
    if (a.input || a.classification || (a.options?.length ?? 0) > 0) { setPending(pending?.label === a.label ? null : a); return }
    if (a.confirm) {
      void confirm({ title: a.label, body: a.confirm, confirmLabel: a.label, danger: a.kind !== 'approve' })
        .then((r) => { if (r) run.mutate(a) })
      return
    }
    run.mutate(a)
  }

  return (
    <div className="rounded-2xl p-4" style={card}>
      <div className="flex flex-wrap items-start gap-x-3 gap-y-1">
        {selectable && onSelect && (
          <input type="checkbox" className="h-4 w-4 mt-0.5 accent-primary" aria-label={`Select ${item.title}`}
            checked={!!selected} onChange={(e) => onSelect(e.target.checked)} />
        )}
        <span className="text-[10px] font-black uppercase tracking-wider px-1.5 py-0.5 rounded"
          style={{ background: 'rgb(var(--fg-rgb) / 0.06)', color: 'rgb(var(--fg-rgb) / 0.6)' }}>{typeLabel}</span>
        {showCompany && item.companyName && (
          <span className="text-[10px] font-bold px-1.5 py-0.5 rounded"
            style={{ background: 'color-mix(in srgb, var(--erp-secondary) 10%, transparent)', color: 'var(--erp-secondary)' }}>{item.companyName}</span>
        )}
        {item.viaHeadOfficeId && (
          <span className="text-[10px] font-bold px-1.5 py-0.5 rounded"
            style={{ background: 'rgb(var(--erp-accent-rgb) / 0.15)', color: 'var(--erp-success)' }}>via {viaName ?? 'head office'}</span>
        )}
        <span className="ml-auto text-[11px] text-white/40">{waited(item.waitingSince)}</span>
      </div>
      <p className="mt-1.5 text-[15px] font-black text-white/90 break-words">{item.title}</p>
      {item.subtitle && <p className="text-xs text-white/50 break-words">{item.subtitle}</p>}

      {item.facts.length > 0 && (
        <dl className="mt-2 grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-x-6 gap-y-1">
          {item.facts.map((f) => (
            <div key={f.label} className="flex gap-2 text-xs min-w-0">
              <dt className="text-white/40 shrink-0">{f.label}</dt>
              <dd className="text-white/75 font-semibold truncate" title={f.value}>{f.value}</dd>
            </div>
          ))}
        </dl>
      )}

      {/* An edit / cancel of a posted journal: show what changes (loads on open). */}
      {item.type === 'journal_request' && item.facts.some((f) => f.label === 'Kind' && (f.value === 'Reversal' || f.value.startsWith('Edit'))) && (
        <div className="mt-2"><JournalRequestDiff requestId={item.id} tenantId={item.tenantId} /></div>
      )}

      <div className="mt-3 flex flex-wrap items-center gap-2">
        {item.actions.map((a) => a.disabledReason ? (
          <span key={a.label} className="text-xs" style={{ color: 'var(--erp-warning)' }}>{a.disabledReason}</span>
        ) : (
          <button key={a.label} onClick={() => click(a)} disabled={run.isPending}
            className={`rounded-lg font-black disabled:opacity-50 ${a.kind === 'approve' ? 'px-5 py-2.5 text-sm' : 'px-3 py-2 text-xs'}`}
            style={a.kind === 'approve'
              ? { background: 'var(--erp-primary)', color: 'var(--erp-on-primary)' }
              : a.kind === 'return'
                ? { background: 'transparent', border: '1px solid var(--border-strong)', color: 'rgb(var(--fg-rgb) / 0.8)' }
                : { background: 'transparent', border: '1px solid var(--erp-danger)', color: 'var(--erp-danger)' }}>
            {run.isPending && run.variables?.label === a.label
              ? (a.kind === 'approve' ? 'Approving…' : a.kind === 'return' ? 'Returning…' : 'Rejecting…')
              : a.label}
          </button>
        ))}
        {item.record && (
          <button onClick={onOpenHr} className="rounded-lg px-3 py-1.5 text-xs font-bold"
            style={{ border: '1px solid var(--border-strong)', color: 'rgb(var(--fg-rgb) / 0.75)' }}>
            Open request
          </button>
        )}
        {item.link && (
          <Link href={item.link} className="text-xs font-bold hover:underline ml-1" style={{ color: 'var(--erp-primary-ink)' }}>
            {item.actions.length === 0 ? 'Review and act →' : 'Open in module →'}
          </Link>
        )}
      </div>

      {pending && (
        <ApprovalActionDialog action={pending} tenantId={item.tenantId}
          warnings={item.facts.find((f) => f.label === 'Warnings')?.value ?? null}
          onClose={() => setPending(null)} onDone={() => { onDecided(`${doneVerb(pending)}: ${item.title}`); setPending(null); onDone() }} />
      )}
      {err && <p className="mt-2 text-xs" style={{ color: 'var(--erp-danger)' }}>{err}</p>}
    </div>
  )
}

/** An HR request in the same record view "My approvals" used — overtime
 *  hours, swaps and notes; it decides through the HR route itself. */
function HrRecordModal({ item, onClose, onChanged }: { item: Item; onClose: () => void; onChanged: () => void }) {
  const rec = item.record!
  const { data: lookups } = useHrLookups(rec.tenantId)
  const { data: org } = useHrOrg(rec.tenantId)
  return (
    <Modal title={`${rec.sectionTitle} — ${rec.employee?.fullName ?? ''}`} wide onClose={onClose}>
      <RecordDetail record={rec} format={rec.format} lookups={lookups} org={org} admin={false} onChanged={onChanged} />
    </Modal>
  )
}
