'use client'
// "From / to" date boxes above a purchasing list (owner, 2026-12-10: POs, GRNs, bills). The list's own route
// takes `from` / `to` (Karachi days); with none it shows its newest rows.
import { Input } from '@/components/finance/ui'

export function DateRange({ label, from, to, onChange }: {
  label: string; from: string; to: string; onChange: (from: string, to: string) => void
}) {
  return (
    <div className="flex flex-wrap items-end gap-2">
      <label className="text-xs text-s-muted">{label} from
        <Input type="date" value={from} max={to || undefined} onChange={(e) => onChange(e.target.value, to)} className="block w-auto mt-0.5 py-1 text-xs" aria-label={`${label} from`} />
      </label>
      <label className="text-xs text-s-muted">to
        <Input type="date" value={to} min={from || undefined} onChange={(e) => onChange(from, e.target.value)} className="block w-auto mt-0.5 py-1 text-xs" aria-label={`${label} to`} />
      </label>
      {(from || to) && <button type="button" onClick={() => onChange('', '')} className="text-xs text-primary underline pb-1.5">Clear dates</button>}
    </div>
  )
}

/** The line under the filter: what the list covers. */
export function DateRangeNote({ dated, count, noun, cap, newest }: { dated: boolean; count: number; noun: string; cap: number; newest: number }) {
  if (dated) return <p className="text-xs text-s-muted">{count} {noun}{count === 1 ? '' : 's'} in these dates.{count >= cap ? ` Only the newest ${cap} are listed — pick a shorter range to see the rest.` : ''}</p>
  return count >= newest ? <p className="text-xs text-s-muted">Showing the newest {newest}. Pick dates above to see older ones.</p> : null
}
