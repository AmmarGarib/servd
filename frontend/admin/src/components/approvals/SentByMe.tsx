'use client'
// "Sent by you — still waiting" (owner, 2026-12-06: "How can i see all pending approvals i have sent to CEO from
// Finance?"). What the signed-in person raised or passed on that the next person has not decided yet, from
// GET /approvals/sent: what it is, which company, when it was sent, who it waits on, and a link to its own screen
// (Pull back / Withdraw live there — this list decides nothing).
import { useState } from 'react'
import Link from 'next/link'
import { useQuery } from '@tanstack/react-query'
import { api } from '../../lib/api'

interface SentRow {
  key: string; type: string; typeLabel: string; company: string | null; title: string; amountCents: number | null
  yourPart: 'raised' | 'passed_on'; waitingOn: 'ceo' | 'finance'; sentAt: string | null; link: string
}

const card = { background: 'var(--surface)', border: '1px solid var(--border)' }
const pkr = (c: number) => `PKR ${(c / 100).toLocaleString('en-PK', { maximumFractionDigits: 2 })}`
const when = (iso: string) => new Date(iso).toLocaleString('en-PK', { day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' })
const waitedDays = (iso: string) => Math.floor((Date.now() - new Date(iso).getTime()) / 86_400_000)
const WAITS: Record<SentRow['waitingOn'], string> = { ceo: 'Waiting for the CEO', finance: 'Waiting for finance' }
type Filter = 'all' | SentRow['waitingOn']

export function SentByMe({ rootKey }: { rootKey: string }) {
  const [open, setOpen] = useState(true)
  const [filter, setFilter] = useState<Filter>('all')
  const { data = [], isLoading, error } = useQuery({
    queryKey: [rootKey, 'sent'],
    queryFn: () => api.get<SentRow[]>('/approvals/sent'),
    refetchInterval: 60_000,
  })
  const count = (w: SentRow['waitingOn']) => data.filter((r) => r.waitingOn === w).length
  const shown = filter === 'all' ? data : data.filter((r) => r.waitingOn === filter)
  const chips: Array<[Filter, string]> = [['all', `All ${data.length}`], ['ceo', `With the CEO ${count('ceo')}`], ['finance', `With finance ${count('finance')}`]]
  return (
    <div className="mt-6 rounded-2xl" style={card}>
      <button type="button" onClick={() => setOpen(!open)} aria-expanded={open}
        className="w-full flex items-center justify-between gap-3 px-4 py-3 text-left">
        <span className="min-w-0">
          <span className="block text-sm font-black text-white/85">Sent by you — still waiting{!isLoading && !error ? ` (${data.length})` : ''}</span>
          <span className="block text-xs text-white/50">What you raised or passed on that the next person has not decided yet.</span>
        </span>
        <span className="text-xs font-bold shrink-0" style={{ color: 'var(--erp-primary-ink)' }}>{open ? 'Hide' : 'Show'}</span>
      </button>
      {open && (
        <div className="px-4 pb-4">
          {isLoading && <p className="text-sm text-white/50">Loading…</p>}
          {error && <p className="text-sm text-s-red">{(error as Error).message}</p>}
          {!isLoading && !error && data.length === 0 && <p className="text-sm text-white/50">Nothing you sent is waiting on anyone.</p>}
          {data.length > 0 && count('ceo') > 0 && count('finance') > 0 && (
            <div className="flex flex-wrap gap-2 mb-2" role="group" aria-label="Who it waits on">
              {chips.map(([id, label]) => (
                <button key={id} type="button" onClick={() => setFilter(id)} aria-pressed={filter === id}
                  className="min-h-9 rounded-full px-3 text-xs font-bold"
                  style={filter === id
                    ? { background: 'var(--erp-primary)', color: 'var(--erp-on-primary)' }
                    : { border: '1px solid var(--border-strong)', color: 'var(--muted)' }}>{label}</button>
              ))}
            </div>
          )}
          <ul className="divide-y" style={{ borderColor: 'var(--border)' }}>
            {shown.map((r) => (
              <li key={r.key} className="py-2.5 flex flex-wrap items-start justify-between gap-x-4 gap-y-1">
                <div className="min-w-0 flex-1 basis-56">
                  <p className="text-sm font-bold text-white/85 break-words">{r.title || r.typeLabel}</p>
                  <p className="text-xs text-white/50 break-words">
                    {r.typeLabel}{r.company ? ` · ${r.company}` : ''}{r.amountCents != null ? ` · ${pkr(r.amountCents)}` : ''}
                    {` · ${r.yourPart === 'raised' ? 'raised by you' : 'passed on by you'}`}
                  </p>
                </div>
                <div className="text-xs sm:text-right">
                  <p className="font-bold text-white/75">{WAITS[r.waitingOn]}</p>
                  <p className="text-white/50">
                    {r.sentAt ? `Sent ${when(r.sentAt)}${waitedDays(r.sentAt) >= 1 ? ` · ${waitedDays(r.sentAt)} day${waitedDays(r.sentAt) === 1 ? '' : 's'}` : ''}` : ''}
                    <Link href={r.link} className="font-bold hover:underline ml-2" style={{ color: 'var(--erp-primary-ink)' }}>Open</Link>
                  </p>
                </div>
              </li>
            ))}
          </ul>
          {data.length > 0 && (
            <p className="text-xs text-white/45 mt-2">Open an item to pull it back or withdraw it. It lives in the company shown beside it — pick that company at the top to see it in its own list.</p>
          )}
        </div>
      )}
    </div>
  )
}
