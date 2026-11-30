'use client'
// Attendance register (owner, 2026-10-21): the attendance list in the owner's 16-column format. A view over the
// existing attendance records (GET /hr/attendance/register) — clicking a row opens the record, as the generic list did.
// Owner, 2026-11-30: pick an EMPLOYEE and filter In / Out / Absent / Day off. A no-check-in absence and a weekly off
// have no record, so the server works them out from the rota (`computed` rows — shown, exported, never opened).

import { useMemo, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { api } from '../../lib/api'
import { card } from '../../lib/hr'
import { useHrLookups } from './HrShell'
import { Select } from '@/components/ui/Select'
import { ExportMenu } from '@/components/ui/ExportMenu'
import { CompactEmptyState } from '../ui/CompactEmptyState'

interface RegisterRow { id: string; manual: boolean; values: string[]; checkIn?: { lat: number; lng: number } | null; statusKey?: string; computed?: boolean }
interface Register { columns: string[]; rows: RegisterRow[]; summary?: Record<string, number>; gapsIncluded?: boolean }

const STATUSES: Array<[string, string]> = [
  ['in', 'In (checked in, not out)'], ['out', 'Out (checked out)'], ['absent', 'Absent'], ['off_day', 'Day off'], ['leave', 'On leave'],
  ['holiday', 'Holiday'], ['present', 'Present'], ['late', 'Late'], ['half_day', 'Half day'],
  ['missing_punch', 'Missing punch'], ['early_departure', 'Early departure'], ['not_in', 'Not checked in yet'],
]
/** The quick counts above the table (each is also a filter). */
const CHIPS: Array<[string, string]> = [['present', 'Present'], ['late', 'Late'], ['absent', 'Absent'], ['off_day', 'Day off'], ['leave', 'On leave'], ['in', 'In'], ['out', 'Out']]
const CURRENT = (st: string) => st === 'active' || st === 'on_leave'
/** Columns that hold times or hours: Time In, Time Out, Late In, Early Out, OT Hours. */
const NUMERIC = new Set([6, 7, 8, 9, 10])
const SOURCE = 11
const STATUS = 14
// Location: where they were at check-in — a map link when the time clock recorded a GPS fix.
const LOCATION = 12
const pad = (n: number) => String(n).padStart(2, '0')
const iso = (d: Date) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`

export function AttendanceRegister({ onOpen, onExportError }: { onOpen: (id: string) => void; onExportError?: (m: string) => void }) {
  const now = new Date()
  const [from, setFrom] = useState(iso(new Date(now.getFullYear(), now.getMonth(), 1)))
  const [to, setTo] = useState(iso(now))
  const [status, setStatus] = useState('')
  const [search, setSearch] = useState('')
  const [employeeId, setEmployeeId] = useState('')
  const { data: lookups } = useHrLookups()
  // Current staff first, then people who have left (their status shown).
  const people = useMemo(() => [...(lookups?.employees ?? [])].sort((a, b) => Number(CURRENT(b.status)) - Number(CURRENT(a.status)) || a.fullName.localeCompare(b.fullName)), [lookups])
  const qs = new URLSearchParams({ from, to, ...(status && { status }), ...(employeeId && { employeeId }) }).toString()
  const { data, error, isLoading, refetch } = useQuery({
    queryKey: ['hr-attendance-register', from, to, status, employeeId],
    queryFn: () => api.get<Register>(`/hr/attendance/register?${qs}`),
    enabled: !!from && !!to && to >= from,
  })
  const q = search.trim().toLowerCase()
  const rows = useMemo(
    () => (data?.rows ?? []).filter((r) => !q || r.values[3]!.toLowerCase().includes(q) || r.values[4]!.toLowerCase().includes(q)),
    [data, q],
  )
  const field = 'rounded-full px-3 py-1 text-xs bg-white/[0.04] border border-white/10 text-white/70'
  return (
    <>
      <div className="flex flex-wrap items-end gap-3 mb-4">
        <label className="text-[10px] uppercase tracking-wider text-white/40 font-bold flex flex-col gap-1">From
          <input type="date" value={from} max={to} onChange={(e) => setFrom(e.target.value)} className={field} />
        </label>
        <label className="text-[10px] uppercase tracking-wider text-white/40 font-bold flex flex-col gap-1">To
          <input type="date" value={to} min={from} onChange={(e) => setTo(e.target.value)} className={field} />
        </label>
        <label className="text-[10px] uppercase tracking-wider text-white/40 font-bold flex flex-col gap-1">Status
          <Select value={status} onChange={(e) => setStatus(e.target.value)} className={field}>
            <option value="">All statuses</option>
            {STATUSES.map(([k, l]) => <option key={k} value={k}>{l}</option>)}
          </Select>
        </label>
        <label className="text-[10px] uppercase tracking-wider text-white/40 font-bold flex flex-col gap-1 min-w-0 max-w-full">Employee
          <Select value={employeeId} onChange={(e) => { setEmployeeId(e.target.value); setSearch('') }} className={`${field} max-w-[16rem]`}>
            <option value="">All employees</option>
            {people.map((e) => <option key={e.id} value={e.id}>{e.fullName} ({e.employeeCode}){CURRENT(e.status) ? '' : ` — ${e.status.replace(/_/g, ' ')}`}</option>)}
          </Select>
        </label>
        {!employeeId && (
          <label className="text-[10px] uppercase tracking-wider text-white/40 font-bold flex flex-col gap-1">Search
            <input type="search" value={search} onChange={(e) => setSearch(e.target.value)} placeholder="Name or ID" className={field} />
          </label>
        )}
        <div className="ml-auto">
          <ExportMenu className="s-btn-secondary text-sm" path={`/hr/attendance/register?${qs}`} filename={`attendance-register-${from}-${to}`} onError={onExportError} />
        </div>
      </div>
      {data?.summary && (
        <div className="flex flex-wrap gap-2 mb-3" role="group" aria-label="Filter by status">
          {CHIPS.map(([k, l]) => {
            const on = status === k
            return (
              <button key={k} type="button" aria-pressed={on} onClick={() => setStatus(on ? '' : k)}
                className="rounded-full px-3 py-1 text-xs font-bold border"
                style={on
                  ? { background: 'rgb(var(--erp-accent-rgb) / 0.22)', borderColor: 'var(--erp-success)', color: 'var(--erp-success)' }
                  : { background: 'rgb(var(--fg-rgb) / 0.04)', borderColor: 'rgb(var(--fg-rgb) / 0.1)', color: 'rgb(var(--fg-rgb) / 0.7)' }}>
                {l} <span className="tabular-nums">{data.summary?.[k] ?? 0}</span>
              </button>
            )
          })}
          {status && <button type="button" className="text-xs underline text-white/50" onClick={() => setStatus('')}>Show all</button>}
        </div>
      )}
      {data && data.gapsIncluded === false && (
        <p className="text-xs text-white/55 mb-3">Absents and days off with no check-in are worked out for one employee, or for everyone over 31 days or fewer. Pick an employee or a shorter period to see them.</p>
      )}
      {to < from && <p className="text-sm text-s-red mb-4" role="alert">“To” is before “From”.</p>}
      {error && <p className="text-sm text-s-red mb-4" role="alert">{(error as Error).message}{' '}<button type="button" className="underline font-bold" onClick={() => void refetch()}>Retry</button></p>}
      {isLoading && <p className="text-sm text-white/40 py-6 text-center" role="status">Loading…</p>}
      {data && rows.length === 0 && (
        <CompactEmptyState message={status ? 'Nothing matches this filter' : 'No attendance in this period'} detail="Change the dates or filters, or add a day with “+ New”." />
      )}
      {data && rows.length > 0 && (
        <div className="rounded-2xl overflow-x-auto" style={card}>
          <table className="w-full text-sm whitespace-nowrap">
            <thead>
              <tr className="text-left text-[10px] uppercase tracking-wider text-white/40">
                {data.columns.map((c, i) => <th key={c} className={`px-3 py-3 font-bold ${NUMERIC.has(i) ? 'text-right' : ''}`}>{c}</th>)}
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => (
                <tr key={r.id} onClick={r.computed ? undefined : () => onOpen(r.id)}
                  title={r.computed ? 'No attendance record for this day — worked out from the rota. Use “Enter days in bulk” to record it.' : undefined}
                  className={`border-t border-white/[0.05] ${r.computed ? '' : 'cursor-pointer hover:bg-white/[0.03]'}`}>
                  {r.values.map((v, i) => (
                    <td key={i} className={`px-3 py-3 ${i === 4 ? 'text-white/85 font-bold' : 'text-white/70'} ${NUMERIC.has(i) ? 'text-right tabular-nums' : ''}`}
                      style={i === STATUS && r.statusKey === 'absent' ? { color: 'var(--erp-danger)', fontWeight: 700 } : i === STATUS && (r.statusKey === 'present') ? { color: 'var(--erp-success)', fontWeight: 700 } : undefined}>
                      {i === LOCATION && r.checkIn ? (
                        <a href={`https://www.google.com/maps?q=${r.checkIn.lat},${r.checkIn.lng}`} target="_blank" rel="noopener noreferrer"
                          onClick={(e) => e.stopPropagation()} className="underline decoration-dotted" style={{ color: 'var(--erp-primary)' }}
                          title="Open where they checked in on the map">{v}</a>
                      ) : (v || '—')}
                      {i === SOURCE && r.manual && <span className="s-badge-amber ml-2 text-[10px]">Entered manually</span>}

                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </>
  )
}
