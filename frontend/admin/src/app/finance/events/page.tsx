'use client'
// Events (owner, 2026-12-10: "an events section. Where I can select relevant PO and expenses to log as event
// expenditure and then end of event can log sales. So we see if event was profitable or not").
// A label + report over POs and cash vouchers — nothing here posts. Backend modules/events/routes.ts.
import { useState } from 'react'
import Link from 'next/link'
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query'
import { api } from '../../../lib/api'
import { fmtPkrWhole, todayPktIso } from '../../../lib/money'
import { Button, Dialog, DialogFooter, Field, Input, Textarea } from '@/components/finance/ui'
import { MoneyInput } from '../../../components/ui/MoneyInput'

interface Result { costCents: number; salesCents: number | null; profitCents: number | null; marginPct: number | null; spentCents?: number; leftoverCents?: number; tillSalesCents?: number; tillBills?: number; eventShifts?: number; otherSalesCents?: number | null }
interface Ev extends Result {
  id: string; name: string; venue: string | null; notes: string | null; status: 'open' | 'closed' | 'cancelled'
  startDate: string; endDate: string | null; salesNote: string | null; lineCount?: number
}
interface Line { id: string; kind: 'purchase_order' | 'cash_voucher' | 'manual' | 'leftover'; label: string; detail: string | null; status: string | null; amountCents: number; counted: boolean; link: string | null; date: string | null }
interface Detail extends Ev { lines: Line[]; days?: Array<{ date: string; cents: number; bills: number }> }
interface PoItem { id: string; name: string; po: string | null; unit: string; quantity: number; rateCents: number }
interface Cand { id: string; label: string; detail: string | null; status: string; amountCents: number; date: string | null }

const KIND: Record<Line['kind'], string> = { purchase_order: 'Purchase order', cash_voucher: 'Cash voucher', manual: 'Other cost', leftover: 'Leftover stock' }
const nice = (s: string | null) => (s ? s.replace(/_/g, ' ') : '')
const dates = (e: { startDate: string; endDate: string | null }) => (e.endDate && e.endDate !== e.startDate ? `${e.startDate} to ${e.endDate}` : e.startDate)
const Badge = ({ s }: { s: Ev['status'] }) => (
  <span className={s === 'closed' ? 's-badge-green' : s === 'cancelled' ? 's-badge-muted' : 's-badge-purple'}>{s === 'open' ? 'Open' : s === 'closed' ? 'Closed' : 'Cancelled'}</span>
)
function Profit({ r, big }: { r: Result; big?: boolean }) {
  if (r.profitCents == null) return <span className="text-s-muted">Sales not logged yet</span>
  const good = r.profitCents >= 0
  return (
    <span className={`${big ? 'text-2xl' : ''} font-bold ${good ? 'text-success' : 'text-s-red'}`}>
      {good ? 'Profit ' : 'Loss '}{fmtPkrWhole(Math.abs(r.profitCents))}{r.marginPct != null ? ` (${r.marginPct}%)` : ''}
    </span>
  )
}

export default function EventsPage() {
  const qc = useQueryClient()
  const [openId, setOpenId] = useState<string | null>(null)
  const [creating, setCreating] = useState(false)
  const { data: events = [], isLoading, error } = useQuery<Ev[]>({ queryKey: ['events'], queryFn: () => api.get('/business-events') })
  const refresh = () => { void qc.invalidateQueries({ queryKey: ['events'] }) }

  return (
    <div className="min-h-screen bg-s-bg">
      <header className="sticky top-0 z-10 bg-s-bg/80 backdrop-blur border-b border-s-border px-4 sm:px-6 py-4 flex flex-wrap items-center justify-between gap-3">
        <div className="min-w-0">
          <p className="text-xs font-semibold text-success">Events</p>
          <h1 className="text-xl font-bold text-s-text">Events</h1>
          <p className="text-xs text-s-muted">Purchases tagged to an event, the sales rung on its till shifts, and whether it made money.</p>
        </div>
        <Button onClick={() => setCreating(true)}>New event</Button>
      </header>

      <main className="px-4 sm:px-6 py-6 max-w-4xl mx-auto space-y-4 min-w-0">
        {isLoading && <p className="text-sm text-s-muted">Loading…</p>}
        {error && <p role="alert" className="text-sm text-s-red break-words">{(error as Error).message}</p>}
        {!isLoading && !error && events.length === 0 && (
          <div className="s-card p-6 text-sm text-s-muted space-y-2">
            <p className="font-semibold text-s-text">No events yet.</p>
            <p>Add an event, attach the purchase orders and cash vouchers spent on it, then log its sales when it ends.</p>
          </div>
        )}
        {events.map((e) => (
          <div key={e.id} className="s-card overflow-hidden">
            <button type="button" onClick={() => setOpenId(openId === e.id ? null : e.id)} aria-expanded={openId === e.id}
              className="w-full text-left p-4 flex flex-wrap items-start justify-between gap-3 hover:bg-s-bg-soft transition-colors">
              <div className="min-w-0">
                <p className="font-bold text-s-text break-words">{e.name} <Badge s={e.status} /></p>
                <p className="text-xs text-s-muted break-words">{dates(e)}{e.venue ? ` · ${e.venue}` : ''}</p>
              </div>
              <div className="text-sm text-right ml-auto">
                <p className="text-s-muted">Cost {fmtPkrWhole(e.costCents)}{e.salesCents != null ? ` · Sales ${fmtPkrWhole(e.salesCents)}` : ''}</p>
                <p><Profit r={e} /></p>
              </div>
            </button>
            {openId === e.id && <EventDetail id={e.id} onChanged={refresh} />}
          </div>
        ))}
      </main>
      {creating && <NewEvent onClose={() => setCreating(false)} onDone={(id) => { setCreating(false); refresh(); setOpenId(id) }} />}
    </div>
  )
}

function NewEvent({ onClose, onDone }: { onClose: () => void; onDone: (id: string) => void }) {
  const [f, setF] = useState({ name: '', startDate: todayPktIso(), endDate: '', venue: '', notes: '' })
  const save = useMutation({
    mutationFn: () => api.post<{ id: string }>('/business-events', { name: f.name.trim(), startDate: f.startDate, endDate: f.endDate || null, venue: f.venue.trim() || null, notes: f.notes.trim() || null }),
    onSuccess: (r) => onDone(r.id),
  })
  const ok = f.name.trim().length >= 2 && !!f.startDate && (!f.endDate || f.endDate >= f.startDate)
  return (
    <Dialog title="New event" onClose={onClose} dirty={!!f.name}>
      <form noValidate className="space-y-4" onSubmit={(e) => { e.preventDefault(); if (ok && !save.isPending) save.mutate() }}>
        <Field label="Event name" required><Input value={f.name} maxLength={120} autoFocus onChange={(e) => setF({ ...f, name: e.target.value })} placeholder="e.g. Karachi Eat 2027" /></Field>
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          <Field label="Starts" required><Input type="date" value={f.startDate} onChange={(e) => setF({ ...f, startDate: e.target.value })} /></Field>
          <Field label="Last day" hint="For an event of several days. Leave empty for one day" error={f.endDate && f.endDate < f.startDate ? 'Before the start date' : undefined}>
            <Input type="date" value={f.endDate} min={f.startDate} onChange={(e) => setF({ ...f, endDate: e.target.value })} />
          </Field>
        </div>
        <Field label="Where"><Input value={f.venue} maxLength={160} onChange={(e) => setF({ ...f, venue: e.target.value })} /></Field>
        <Field label="Notes"><Textarea value={f.notes} rows={2} maxLength={1000} onChange={(e) => setF({ ...f, notes: e.target.value })} /></Field>
        <p className="text-xs text-s-muted">The event is added to the company you have open.</p>
        {save.isError && <p role="alert" className="text-sm font-semibold text-s-red break-words">{(save.error as Error).message}</p>}
        <DialogFooter onCancel={onClose}><Button type="submit" disabled={!ok || save.isPending}>{save.isPending ? 'Saving…' : 'Add event'}</Button></DialogFooter>
      </form>
    </Dialog>
  )
}

function EventDetail({ id, onChanged }: { id: string; onChanged: () => void }) {
  const qc = useQueryClient()
  const { data: d, isLoading, error } = useQuery<Detail>({ queryKey: ['events', id], queryFn: () => api.get(`/business-events/${id}`) })
  const [pick, setPick] = useState<'purchase_order' | 'cash_voucher' | null>(null)
  const [other, setOther] = useState(false)
  const [leftover, setLeftover] = useState(false)
  const [closing, setClosing] = useState(false)
  const [reason, setReason] = useState<'reopen' | 'cancel' | null>(null)
  const done = () => { void qc.invalidateQueries({ queryKey: ['events', id] }); onChanged() }
  const remove = useMutation({ mutationFn: (costId: string) => api.delete(`/business-events/${id}/costs/${costId}`), onSuccess: done })

  if (isLoading) return <p className="px-4 pb-4 text-sm text-s-muted">Loading…</p>
  if (error || !d) return <p role="alert" className="px-4 pb-4 text-sm text-s-red break-words">{(error as Error | null)?.message ?? 'Could not load this event'}</p>
  const open = d.status === 'open'
  return (
    <div className="border-t border-s-border p-4 space-y-4">
      <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
        <div className="rounded-xl border border-s-border p-3"><p className="text-xs text-s-muted">Cost</p><p className="text-lg font-bold text-s-text">{fmtPkrWhole(d.costCents)}</p>
          <p className="text-xs text-s-muted break-words">Spent {fmtPkrWhole(d.spentCents ?? d.costCents)}{d.leftoverCents ? ` − leftover stock ${fmtPkrWhole(d.leftoverCents)}` : ''}</p></div>
        <div className="rounded-xl border border-s-border p-3"><p className="text-xs text-s-muted">Sales (before sales tax)</p><p className="text-lg font-bold text-s-text">{d.salesCents != null ? fmtPkrWhole(d.salesCents) : '—'}</p>
          <p className="text-xs text-s-muted break-words">
            {(d.eventShifts ?? 0) > 0 ? `Till: ${fmtPkrWhole(d.tillSalesCents ?? 0)} from ${d.tillBills ?? 0} bill${d.tillBills === 1 ? '' : 's'} on ${d.eventShifts} event shift${d.eventShifts === 1 ? '' : 's'}` : 'No event shift opened on the till yet'}
            {d.otherSalesCents ? ` · Other: ${fmtPkrWhole(d.otherSalesCents)}` : ''}
          </p></div>
        <div className="rounded-xl border border-s-border p-3"><p className="text-xs text-s-muted">Result</p><p className="text-sm"><Profit r={d} big={d.profitCents != null} /></p></div>
      </div>
      {(d.days?.length ?? 0) > 1 && (
        <div>
          <p className="text-sm font-bold text-s-text mb-2">Till sales day by day</p>
          <ul className="rounded-xl border border-s-border divide-y divide-s-border/60">
            {d.days!.map((x) => (
              <li key={x.date} className="px-3 py-2 flex justify-between gap-3 text-sm">
                <span className="text-s-text">{x.date} <span className="text-xs text-s-muted">· {x.bills} bill{x.bills === 1 ? '' : 's'}</span></span>
                <span className="font-semibold text-s-text whitespace-nowrap">{fmtPkrWhole(x.cents)}</span>
              </li>
            ))}
          </ul>
        </div>
      )}
      {d.notes && <p className="text-sm text-s-muted break-words">{d.notes}</p>}
      {d.salesNote && <p className="text-xs text-s-muted break-words">Sales note: {d.salesNote}</p>}

      <div>
        <p className="text-sm font-bold text-s-text mb-2">What was spent, and what was left over</p>
        {d.lines.length === 0 ? (
          <p className="text-sm text-s-muted">Nothing attached yet.</p>
        ) : (
          <ul className="rounded-xl border border-s-border divide-y divide-s-border/60">
            {d.lines.map((l) => (
              <li key={l.id} className="px-3 py-2 flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
                <div className="min-w-0 text-sm">
                  <p className="font-semibold text-s-text break-words">
                    {l.link ? <Link href={l.link} className="text-primary-ink underline">{l.label}</Link> : l.label}
                    <span className="ml-2 text-xs font-normal text-s-muted">{KIND[l.kind]}{l.status ? ` · ${nice(l.status)}` : ''}</span>
                  </p>
                  {l.detail && <p className="text-xs text-s-muted break-words">{l.detail}</p>}
                  {!l.counted && <p className="text-xs text-s-amber">Not counted — this document is {nice(l.status) || 'gone'}.</p>}
                </div>
                <div className="flex items-center gap-3 ml-auto">
                  <span className={`text-sm font-semibold whitespace-nowrap ${l.kind === 'leftover' ? 'text-success' : 'text-s-text'}`}>{l.kind === 'leftover' ? '− ' : ''}{fmtPkrWhole(l.amountCents)}</span>
                  {open && <button type="button" disabled={remove.isPending} onClick={() => remove.mutate(l.id)} aria-label={`Take ${l.label} off this event`}
                    className="text-xs font-semibold text-s-muted hover:text-s-red [@media(pointer:coarse)]:min-h-11">Remove</button>}
                </div>
              </li>
            ))}
          </ul>
        )}
        {remove.isError && <p role="alert" className="text-sm text-s-red mt-1 break-words">{(remove.error as Error).message}</p>}
        <p className="text-xs text-s-muted mt-2">A purchase order counts at its current total; its own cash voucher is already inside it, so it is not added separately.</p>
      </div>

      <div className="flex flex-wrap gap-2">
        {open && <>
          <Button size="sm" variant="secondary" onClick={() => setPick('purchase_order')}>Add purchase order</Button>
          <Button size="sm" variant="secondary" onClick={() => setPick('cash_voucher')}>Add cash voucher</Button>
          <Button size="sm" variant="secondary" onClick={() => setOther(true)}>Add other cost</Button>
          <Button size="sm" variant="secondary" onClick={() => setLeftover(true)}>Log leftover stock</Button>
          <Button size="sm" onClick={() => setClosing(true)}>Log sales &amp; close</Button>
        </>}
        {d.status === 'closed' && <Button size="sm" variant="secondary" onClick={() => setReason('reopen')}>Reopen to change</Button>}
        {d.status !== 'cancelled' && <Button size="sm" variant="secondary" onClick={() => setReason('cancel')}>Cancel event</Button>}
        {d.status === 'cancelled' && <Button size="sm" variant="secondary" onClick={() => setReason('reopen')}>Bring back</Button>}
      </div>

      {pick && <PickDoc eventId={id} kind={pick} onClose={() => setPick(null)} onDone={done} />}
      {other && <OtherCost eventId={id} onClose={() => setOther(false)} onDone={() => { setOther(false); done() }} />}
      {leftover && <LeftoverStock eventId={id} onClose={() => setLeftover(false)} onDone={() => { setLeftover(false); done() }} />}
      {closing && <CloseEvent d={d} onClose={() => setClosing(false)} onDone={() => { setClosing(false); done() }} />}
      {reason && <ReasonBox eventId={id} action={reason} onClose={() => setReason(null)} onDone={() => { setReason(null); done() }} />}
    </div>
  )
}

function PickDoc({ eventId, kind, onClose, onDone }: { eventId: string; kind: 'purchase_order' | 'cash_voucher'; onClose: () => void; onDone: () => void }) {
  const [q, setQ] = useState('')
  const qc = useQueryClient()
  const key = ['events', eventId, 'candidates', kind, q]
  const { data: rows = [], isLoading } = useQuery<Cand[]>({ queryKey: key, queryFn: () => api.get(`/business-events/${eventId}/candidates?kind=${kind}&q=${encodeURIComponent(q)}`) })
  const add = useMutation({
    mutationFn: (refId: string) => api.post(`/business-events/${eventId}/costs`, { kind, refId }),
    onSuccess: () => { void qc.invalidateQueries({ queryKey: ['events', eventId, 'candidates'] }); onDone() },
  })
  const what = kind === 'purchase_order' ? 'purchase order' : 'cash voucher'
  return (
    <Dialog title={`Add a ${what}`} onClose={onClose} wide>
      <div className="space-y-3">
        <Input value={q} onChange={(e) => setQ(e.target.value)} autoFocus aria-label={`Search ${what}s`}
          placeholder={kind === 'purchase_order' ? 'Search by PO number or supplier' : 'Search by voucher number, purpose or payee'} />
        {add.isError && <p role="alert" className="text-sm font-semibold text-s-red break-words">{(add.error as Error).message}</p>}
        {isLoading ? <p className="text-sm text-s-muted">Loading…</p> : rows.length === 0 ? (
          <p className="text-sm text-s-muted">{q ? 'Nothing matches.' : `No ${what}s left to add — each one can sit on one event only.`}</p>
        ) : (
          <ul className="rounded-xl border border-s-border divide-y divide-s-border/60 max-h-[55vh] overflow-y-auto">
            {rows.map((r) => (
              <li key={r.id} className="px-3 py-2 flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
                <div className="min-w-0 text-sm">
                  <p className="font-semibold text-s-text break-words">{r.label} <span className="text-xs font-normal text-s-muted">{r.date} · {nice(r.status)}</span></p>
                  {r.detail && <p className="text-xs text-s-muted break-words">{r.detail}</p>}
                </div>
                <div className="flex items-center gap-3 ml-auto">
                  <span className="text-sm font-semibold text-s-text whitespace-nowrap">{fmtPkrWhole(r.amountCents)}</span>
                  <Button size="sm" disabled={add.isPending} onClick={() => add.mutate(r.id)}>Add</Button>
                </div>
              </li>
            ))}
          </ul>
        )}
        <div className="flex justify-end"><Button variant="secondary" onClick={onClose}>Done</Button></div>
      </div>
    </Dialog>
  )
}

function OtherCost({ eventId, onClose, onDone }: { eventId: string; onClose: () => void; onDone: () => void }) {
  const [description, setDescription] = useState('')
  const [cents, setCents] = useState(0)
  const save = useMutation({ mutationFn: () => api.post(`/business-events/${eventId}/costs`, { kind: 'manual', description: description.trim(), amountCents: cents }), onSuccess: onDone })
  const ok = description.trim().length >= 2 && cents > 0
  return (
    <Dialog title="Add another cost" onClose={onClose} dirty={!!description || cents > 0}>
      <form noValidate className="space-y-4" onSubmit={(e) => { e.preventDefault(); if (ok && !save.isPending) save.mutate() }}>
        <p className="text-sm text-s-muted">For a cost with no purchase order or voucher — staff time, stock taken from the kitchen, a fee paid another way. It is a note on this event only; it does not go into the books.</p>
        <Field label="What was it" required><Input value={description} maxLength={200} autoFocus onChange={(e) => setDescription(e.target.value)} /></Field>
        <Field label="Amount (PKR)" required><MoneyInput value={cents} onChange={setCents} ariaLabel="Amount" className="s-input" /></Field>
        {save.isError && <p role="alert" className="text-sm font-semibold text-s-red break-words">{(save.error as Error).message}</p>}
        <DialogFooter onCancel={onClose}><Button type="submit" disabled={!ok || save.isPending}>{save.isPending ? 'Saving…' : 'Add cost'}</Button></DialogFooter>
      </form>
    </Dialog>
  )
}

/** Stock left over at the end of the event (owner, 2026-12-11): what is left × the rate paid comes off the event's cost. */
function LeftoverStock({ eventId, onClose, onDone }: { eventId: string; onClose: () => void; onDone: () => void }) {
  const { data: items = [], isLoading } = useQuery<PoItem[]>({ queryKey: ['events', eventId, 'po-items'], queryFn: () => api.get(`/business-events/${eventId}/po-items`) })
  const [left, setLeft] = useState<Record<string, string>>({})
  const [description, setDescription] = useState('')
  const [cents, setCents] = useState(0)
  const rows = items.map((it) => {
    const q = Math.min(Math.max(Number(left[it.id]) || 0, 0), it.quantity)
    return { it, q, value: Math.round(q * it.rateCents) }
  }).filter((r) => r.q > 0 && r.value > 0)
  const typedOk = description.trim().length >= 2 && cents > 0
  const total = rows.reduce((t, r) => t + r.value, 0) + (typedOk ? cents : 0)
  const save = useMutation({
    mutationFn: async () => {
      for (const r of rows) await api.post(`/business-events/${eventId}/costs`, { kind: 'leftover', description: `${r.it.name} — ${r.q} ${r.it.unit} left`.slice(0, 200), amountCents: r.value })
      if (typedOk) await api.post(`/business-events/${eventId}/costs`, { kind: 'leftover', description: description.trim(), amountCents: cents })
    },
    onSuccess: onDone,
  })
  const ok = total > 0
  return (
    <Dialog title="Log leftover stock" onClose={onClose} dirty={ok}>
      <form noValidate className="space-y-4" onSubmit={(e) => { e.preventDefault(); if (ok && !save.isPending) save.mutate() }}>
        <p className="text-sm text-s-muted">What was bought for the event and is still unused. Its value comes off the event&apos;s cost. This is a note on the event only — it does not move stock or touch the books.</p>
        {isLoading && <p className="text-sm text-s-muted">Loading what was bought…</p>}
        {!isLoading && items.length === 0 && <p className="text-sm text-s-muted">No purchase order is on this event yet — type the leftover below.</p>}
        {items.length > 0 && (
          <ul className="rounded-xl border border-s-border divide-y divide-s-border/60 max-h-72 overflow-y-auto">
            {items.map((it) => (
              <li key={it.id} className="px-3 py-2 flex flex-wrap items-center justify-between gap-2">
                <div className="min-w-0 text-sm">
                  <p className="font-semibold text-s-text break-words">{it.name}</p>
                  <p className="text-xs text-s-muted break-words">Bought {it.quantity} {it.unit} at {fmtPkrWhole(it.rateCents)} / {it.unit}{it.po ? ` · ${it.po}` : ''}</p>
                </div>
                <label className="flex items-center gap-2 text-xs text-s-muted ml-auto">Left
                  <Input type="number" inputMode="decimal" min={0} max={it.quantity} step="any" value={left[it.id] ?? ''} aria-label={`${it.name} left over, in ${it.unit}`}
                    onChange={(e) => setLeft({ ...left, [it.id]: e.target.value })} className="w-24" />
                  <span>{it.unit}</span>
                </label>
              </li>
            ))}
          </ul>
        )}
        <Field label="Anything else left over" hint="Optional — something not on a purchase order."><Input value={description} maxLength={200} placeholder="e.g. 3 gas cylinders, half full" onChange={(e) => setDescription(e.target.value)} /></Field>
        {description.trim().length >= 2 && <Field label="Its value (PKR)"><MoneyInput value={cents} onChange={setCents} ariaLabel="Value of the other leftover" className="s-input" /></Field>}
        <p className="text-sm font-semibold text-s-text" aria-live="polite">Leftover stock in total: {fmtPkrWhole(total)}</p>
        {save.isError && <p role="alert" className="text-sm font-semibold text-s-red break-words">{(save.error as Error).message}</p>}
        <DialogFooter onCancel={onClose}><Button type="submit" disabled={!ok || save.isPending}>{save.isPending ? 'Saving…' : 'Save leftover stock'}</Button></DialogFooter>
      </form>
    </Dialog>
  )
}

function CloseEvent({ d, onClose, onDone }: { d: Detail; onClose: () => void; onDone: () => void }) {
  const [cents, setCents] = useState(d.otherSalesCents ?? 0)
  const till = d.tillSalesCents ?? 0
  const [note, setNote] = useState(d.salesNote ?? '')
  const save = useMutation({ mutationFn: () => api.post(`/business-events/${d.id}/close`, { salesCents: cents, salesNote: note.trim() || null }), onSuccess: onDone })
  const profit = till + cents - d.costCents
  return (
    <Dialog title={`Log sales — ${d.name}`} onClose={onClose} dirty={cents !== (d.otherSalesCents ?? 0)}>
      <form noValidate className="space-y-4" onSubmit={(e) => { e.preventDefault(); if (!save.isPending) save.mutate() }}>
        <Field label="Sales NOT rung on an event shift (PKR)" hint="Before sales tax. Leave 0 when everything was rung on the till's event shift — those bills are counted by themselves.">
          <MoneyInput value={cents} onChange={setCents} ariaLabel="Total sales" className="s-input" autoFocus />
        </Field>
        <Field label="Note"><Textarea value={note} rows={2} maxLength={500} onChange={(e) => setNote(e.target.value)} placeholder="e.g. two days, cash and card" /></Field>
        <div className="rounded-xl border border-s-border p-3 text-sm space-y-1" aria-live="polite">
          <div className="flex justify-between gap-3"><span className="text-s-muted">Till sales (event shifts)</span><span className="font-semibold text-s-text">{fmtPkrWhole(till)}</span></div>
          <div className="flex justify-between gap-3"><span className="text-s-muted">Other sales</span><span className="font-semibold text-s-text">{fmtPkrWhole(cents)}</span></div>
          <div className="flex justify-between gap-3"><span className="text-s-muted">Cost (spent − leftover stock)</span><span className="font-semibold text-s-text">{fmtPkrWhole(d.costCents)}</span></div>
          <div className="flex justify-between gap-3 border-t border-s-border pt-1"><span className="font-bold text-s-text">{profit >= 0 ? 'Profit' : 'Loss'}</span><span className={`font-bold ${profit >= 0 ? 'text-success' : 'text-s-red'}`}>{fmtPkrWhole(Math.abs(profit))}</span></div>
        </div>
        {save.isError && <p role="alert" className="text-sm font-semibold text-s-red break-words">{(save.error as Error).message}</p>}
        <DialogFooter onCancel={onClose}><Button type="submit" disabled={save.isPending}>{save.isPending ? 'Saving…' : 'Save & close event'}</Button></DialogFooter>
      </form>
    </Dialog>
  )
}

function ReasonBox({ eventId, action, onClose, onDone }: { eventId: string; action: 'reopen' | 'cancel'; onClose: () => void; onDone: () => void }) {
  const [text, setText] = useState('')
  const save = useMutation({ mutationFn: () => api.post(`/business-events/${eventId}/${action}`, { reason: text.trim() }), onSuccess: onDone })
  const ok = text.trim().length >= 10
  return (
    <Dialog title={action === 'reopen' ? 'Reopen this event' : 'Cancel this event'} onClose={onClose} dirty={!!text}>
      <form noValidate className="space-y-4" onSubmit={(e) => { e.preventDefault(); if (ok && !save.isPending) save.mutate() }}>
        <p className="text-sm text-s-muted">{action === 'reopen' ? 'Its costs and sales can be changed again. Close it again when done.' : 'It stays on the list as cancelled. The purchase orders and vouchers on it are not touched.'}</p>
        <Field label="Why" required hint="At least 10 characters"><Textarea value={text} rows={3} maxLength={500} autoFocus onChange={(e) => setText(e.target.value)} /></Field>
        {save.isError && <p role="alert" className="text-sm font-semibold text-s-red break-words">{(save.error as Error).message}</p>}
        <DialogFooter onCancel={onClose}><Button type="submit" disabled={!ok || save.isPending}>{save.isPending ? 'Saving…' : action === 'reopen' ? 'Reopen' : 'Cancel event'}</Button></DialogFooter>
      </form>
    </Dialog>
  )
}
