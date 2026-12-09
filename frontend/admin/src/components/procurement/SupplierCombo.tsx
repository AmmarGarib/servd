'use client'
// Type-to-search supplier box for the PO form (owner, 2026-12-09: "I should be able to add new supplier in dropdown
// like I do when I dont have an ingredient"). Type a name: the servd list narrows; no match → "Add … as a new
// supplier" (Enter picks the first row). The panel is the shared AnchoredMenu (docs/UI_CHECKLIST.md).
import { useMemo, useRef, useState } from 'react'
import { AnchoredMenu } from '../ui/AnchoredMenu'

export interface SupplierOption { value: string; label: string }

export function SupplierCombo({ options, value, onPick, onAddNew, className = '' }: {
  options: SupplierOption[]
  /** '' = no supplier yet. */
  value: string
  onPick: (value: string) => void
  /** Open the "new supplier" form with the typed name. */
  onAddNew: (name: string) => void
  className?: string
}) {
  const box = useRef<HTMLInputElement>(null)
  const [open, setOpen] = useState(false)
  const [text, setText] = useState('')
  const [at, setAt] = useState(0)
  const picked = options.find((o) => o.value === value)?.label ?? ''
  const q = text.trim().toLowerCase()
  const shown = useMemo(() => (q ? options.filter((o) => o.label.toLowerCase().includes(q)) : options).slice(0, 60), [options, q])
  const exact = !!q && options.some((o) => o.label.trim().toLowerCase() === q)
  // Rows: the matches, then "add new" (when something is typed that is not already a supplier), then "no supplier".
  const rows: Array<{ key: string; label: string; run: () => void; tone?: 'add' | 'muted' }> = [
    ...shown.map((o) => ({ key: o.value, label: o.label, run: () => onPick(o.value) })),
    ...(q && !exact ? [{ key: '__new', label: `+ Add “${text.trim()}” as a new supplier`, run: () => onAddNew(text.trim()), tone: 'add' as const }] : []),
    ...(!q ? [{ key: '__add', label: '+ Add a new supplier…', run: () => onAddNew(''), tone: 'add' as const }, { key: '__none', label: 'No supplier yet (choose later)', run: () => onPick(''), tone: 'muted' as const }] : []),
  ]
  const close = () => { setOpen(false); setText(''); setAt(0) }
  const choose = (i: number) => { const r = rows[i]; if (!r) return; r.run(); close(); box.current?.blur() }

  return (
    <>
      <input ref={box} type="text" role="combobox" aria-expanded={open} aria-autocomplete="list" aria-label="Supplier" autoComplete="off" enterKeyHint="search"
        className={className} placeholder={picked || 'Type a supplier’s name…'}
        value={open ? text : picked}
        onFocus={() => { setOpen(true); setText(''); setAt(0) }}
        onChange={(e) => { setText(e.target.value); setAt(0); setOpen(true) }}
        onKeyDown={(e) => {
          if (e.key === 'ArrowDown') { e.preventDefault(); setOpen(true); setAt((i) => Math.min(i + 1, rows.length - 1)) }
          else if (e.key === 'ArrowUp') { e.preventDefault(); setAt((i) => Math.max(i - 1, 0)) }
          else if (e.key === 'Enter') { e.preventDefault(); if (open) choose(at) }
          else if (e.key === 'Tab') close()
        }} />
      <AnchoredMenu anchor={box} open={open} onClose={close} matchWidth minWidth={240} role="listbox" maxHeight={300}>
        {rows.map((r, i) => (
          <button key={r.key} type="button" role="option" aria-selected={i === at}
            onMouseDown={(e) => e.preventDefault()} onMouseEnter={() => setAt(i)} onClick={() => choose(i)}
            className={`block min-h-11 w-full px-3 py-2 text-left text-sm ${i === at ? 'bg-s-bg' : ''} ${r.tone === 'add' ? 'font-bold text-primary' : r.tone === 'muted' ? 'text-s-muted' : 'text-s-text'}`}>
            <span className="block whitespace-normal break-words">{r.label}</span>
          </button>
        ))}
        {rows.length === 0 && <p className="px-3 py-2 text-sm text-s-muted">No supplier by that name.</p>}
      </AnchoredMenu>
    </>
  )
}
