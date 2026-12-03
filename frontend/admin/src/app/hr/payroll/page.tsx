'use client'
// Payroll runs — spec §14.

import Link from 'next/link'
import { ClassificationChip, type PaymentClassification } from '@/components/finance/PaymentClassificationFields'
import { useEffect, useState } from 'react'
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query'
import { useRouter } from 'next/navigation'
import { api } from '../../../lib/api'
import { card, btn, btnGhost, rs, human, STATUS_COLOR, type HrRecord } from '../../../lib/hr'
import { HrShell, useHrAccess } from '../../../components/hr/HrShell'
import { MarkSettlementPaid, UndoSettlementPaid } from '../../../components/hr/RecordMoney'
import { Select } from '@/components/ui/Select'
import { CompactEmptyState } from '../../../components/ui/CompactEmptyState'

interface Run { id: string; period: string; status: string; paymentClassification?: PaymentClassification | null; totals: { employees?: number; netCents?: number; grossCents?: number; warnings?: string[] }; createdAt: string }

const MONTH_NAMES = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December']

/** <input type=month> where it exists; month + year dropdowns where it does not (desktop Safari, older iOS). */
function MonthPicker({ value, onChange }: { value: string; onChange: (v: string) => void }) {
  const [native, setNative] = useState(true)
  useEffect(() => {
    const i = document.createElement('input')
    i.setAttribute('type', 'month')
    setNative(i.type === 'month')
  }, [])
  if (native) {
    return <input type="month" value={value} onChange={(e) => { if (e.target.value) onChange(e.target.value) }} aria-label="Month"
      className="rounded-lg px-3 py-1.5 text-sm bg-white/[0.04] border border-white/10 text-white/90" />
  }
  const [y, m] = value.split('-')
  const thisYear = new Date().getFullYear()
  const years = [thisYear - 2, thisYear - 1, thisYear, thisYear + 1]
  return (
    <span className="flex gap-2">
      <Select aria-label="Month" value={m} onChange={(e) => onChange(`${y}-${e.target.value}`)} className="rounded-lg px-3 py-1.5 text-sm bg-white/[0.04] border border-white/10 text-white/90">
        {MONTH_NAMES.map((n, i) => <option key={n} value={String(i + 1).padStart(2, '0')}>{n}</option>)}
      </Select>
      <Select aria-label="Year" value={y} onChange={(e) => onChange(`${e.target.value}-${m}`)} className="rounded-lg px-3 py-1.5 text-sm bg-white/[0.04] border border-white/10 text-white/90">
        {years.map((yy) => <option key={yy} value={String(yy)}>{yy}</option>)}
      </Select>
    </span>
  )
}

export default function PayrollRunsPage() {
  const router = useRouter()
  const qc = useQueryClient()
  const now = new Date()
  const [period, setPeriod] = useState(`${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`)
  const [err, setErr] = useState('')
  const { data: runs = [], isLoading, error, refetch } = useQuery({ queryKey: ['hr-payroll-runs'], queryFn: () => api.get<Run[]>('/hr/payroll/runs') })
  const existing = runs.find((r) => r.period === period)
  const create = useMutation({
    mutationFn: () => api.post<Run>('/hr/payroll/runs', { period }),
    onSuccess: (r) => { void qc.invalidateQueries(); router.push(`/hr/payroll/${r.id}`) },
    onError: (e: Error) => setErr(e.message),
  })
  return (
    <HrShell title="Payroll" subtitle="Each month is calculated from attendance, leave, approved overtime, adjustments and loans. Check it, have someone else approve it, then lock it.">
      <div className="rounded-2xl p-4 flex flex-wrap items-center gap-3 mb-5" style={card}>
        <p className="text-sm font-bold text-white/85">Run payroll for</p>
        <MonthPicker value={period} onChange={(v) => { setPeriod(v); setErr('') }} />
        {existing ? (
          <p className="text-sm text-white/70">Payroll for this month already exists · <Link href={`/hr/payroll/${existing.id}`} className="font-bold text-primary-ink underline">Open</Link></p>
        ) : (
          <button className={btn} disabled={create.isPending || isLoading} onClick={() => { setErr(''); create.mutate() }}>{create.isPending ? 'Calculating…' : 'Calculate'}</button>
        )}
        {err && <p className="text-xs text-s-red" role="alert">{err}</p>}
      </div>
      {error && <p className="text-sm text-s-red mb-3" role="alert">{(error as Error).message}{' '}<button type="button" className="underline font-bold" onClick={() => void refetch()}>Retry</button></p>}
      <div className="rounded-2xl overflow-hidden" style={card}>
        {isLoading && <p className="p-8 text-center text-sm text-white/40" role="status">Loading payroll runs…</p>}
        {!isLoading && !error && runs.length === 0 && <CompactEmptyState message="No payroll yet. Pick a month above and press Calculate." />}
        {runs.map((r) => (
          <Link key={r.id} href={`/hr/payroll/${r.id}`} className="px-4 py-3 border-t border-white/[0.05] first:border-t-0 flex flex-wrap items-center gap-x-4 gap-y-1 text-sm hover:bg-white/[0.03]">
            <span className="font-black text-white/90 w-24">{r.period}</span>
            <span className="text-white/60">{r.totals.employees ?? 0} employees</span>
            <span className="text-white/80">Net {rs(r.totals.netCents ?? 0)}</span>
            {(r.totals.warnings?.length ?? 0) > 0 && <span className="text-xs text-s-amber">{r.totals.warnings!.length} warning(s)</span>}
            {r.paymentClassification && <ClassificationChip value={r.paymentClassification} />}
            <span className="ml-auto text-xs font-bold" style={{ color: STATUS_COLOR[r.status] ?? 'var(--erp-warning)' }}>{r.status === 'finance_review' ? 'With finance' : r.status === 'finance_checked' ? 'Waiting for the CEO' : human(r.status)}</span>
          </Link>
        ))}
      </div>
      <SettlementsToPay />
    </HrShell>
  )
}

type SettlementToPay = HrRecord & { ownPay?: boolean }

/** Approved full & final settlements not marked paid yet — finance pays them
 *  here (owner, 2026-10-16), as the CEO, a co-owner or management can. A
 *  settlement carrying your own pay is someone else's to mark paid. */
function SettlementsToPay() {
  const qc = useQueryClient()
  const { isPayrollPayer } = useHrAccess()
  const [msg, setMsg] = useState('')
  const { data = [], error } = useQuery({
    queryKey: ['hr-fnf-to-pay'],
    queryFn: () => api.get<SettlementToPay[]>('/hr/final-settlement/to-pay'),
    enabled: isPayrollPayer,
    retry: false,
  })
  const { data: paid = [] } = useQuery({
    queryKey: ['hr-fnf-to-pay', 'paid'],
    queryFn: () => api.get<SettlementToPay[]>('/hr/final-settlement/to-pay?paid=1'),
    enabled: isPayrollPayer,
    retry: false,
  })
  const backfill = useMutation({
    mutationFn: () => api.post<{ posted: string[]; alreadyPosted: number; failed: Array<{ employee: string | null; reason: string }> }>('/hr/final-settlement/post-unposted', {}),
    onSuccess: (r) => {
      setMsg([`${r.posted.length} booked`, r.alreadyPosted ? `${r.alreadyPosted} already on the books` : '', ...r.failed.map((f) => `${f.employee ?? 'A settlement'}: ${f.reason}`)].filter(Boolean).join(' · '))
      void qc.invalidateQueries({ queryKey: ['hr-fnf-to-pay'] })
    },
    onError: (e: Error) => setMsg(e.message),
  })
  if (!isPayrollPayer) return null
  return (
    <div className="rounded-2xl p-4 mt-5 space-y-3" style={card}>
      <div className="flex flex-wrap items-center gap-3">
        <p className="text-sm font-bold text-white/85">Full &amp; final settlements to pay</p>
        <button className={`${btnGhost} ml-auto`} disabled={backfill.isPending} onClick={() => { setMsg(''); backfill.mutate() }}>
          {backfill.isPending ? 'Booking…' : 'Post approved settlements'}
        </button>
      </div>
      {msg && <p className="text-xs text-white/60" role="status">{msg}</p>}
      {error && <p className="text-xs text-s-red" role="alert">{(error as Error).message}</p>}
      {!error && data.length === 0 && <p className="text-xs text-white/40">Nothing waiting — every approved settlement is paid.</p>}
      {data.map((r) => (
        <div key={r.id} className="border-t border-white/[0.05] pt-3 space-y-2">
          <p className="text-sm text-white/80">
            <strong className="text-white/90">{r.employee ? `${r.employee.fullName} (${r.employee.employeeCode})` : 'Settlement'}</strong> · net {rs(r.amountCents)}
          </p>
          {r.ownPay
            ? <p className="text-[11px] text-white/40">This is your own settlement — someone else marks it paid.</p>
            : <MarkSettlementPaid record={r} onChanged={() => void qc.invalidateQueries({ queryKey: ['hr-fnf-to-pay'] })} />}
        </div>
      ))}
      {paid.length > 0 && (
        <div className="border-t border-white/[0.05] pt-3 space-y-2">
          <p className="text-[11px] font-black uppercase tracking-wider text-white/40">Paid in the last 90 days</p>
          {paid.map((r) => (
            <div key={r.id} className="space-y-1.5">
              <p className="text-sm text-white/80 break-words">
                <strong className="text-white/90">{r.employee ? `${r.employee.fullName} (${r.employee.employeeCode})` : 'Settlement'}</strong>
                {' '}· paid {rs(typeof r.data['_paidCents'] === 'number' ? r.data['_paidCents'] : r.amountCents)}
                {typeof r.data['_paidOn'] === 'string' ? ` on ${r.data['_paidOn'].slice(0, 10)}` : ''}
              </p>
              {r.ownPay
                ? <p className="text-[11px] text-white/40">This is your own settlement — someone else undoes it.</p>
                : <UndoSettlementPaid record={r} onChanged={() => void qc.invalidateQueries({ queryKey: ['hr-fnf-to-pay'] })} />}
            </div>
          ))}
        </div>
      )}
    </div>
  )
}
