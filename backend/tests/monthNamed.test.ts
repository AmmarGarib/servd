// Payroll narration shows the month's name (owner, 2026-12-01: "It should show Month name, instead of dates only").
import { describe, it, expect } from 'vitest'
import { monthNamed, readableDescription } from '../src/modules/accounting/particulars.js'

describe('monthNamed', () => {
  it('names the month of a payroll period', () => {
    expect(monthNamed('2026-11')).toBe('November 2026')
    expect(monthNamed('Payroll 2026-11')).toBe('Payroll November 2026')
    expect(readableDescription('Payroll 2026-01 paid')).toBe('Payroll January 2026 paid')
    expect(monthNamed('Payroll accrual 2026-10')).toBe('Payroll accrual October 2026')
  })
  it('leaves full dates and other text alone', () => {
    expect(monthNamed('Payroll 2026-11-30 note')).toBe('Payroll 2026-11-30 note')
    expect(monthNamed('Invoice 2026-11')).toBe('Invoice 2026-11')
    expect(monthNamed('Payroll November 2026')).toBe('Payroll November 2026')
  })
})
