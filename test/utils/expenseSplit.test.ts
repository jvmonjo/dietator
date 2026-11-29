import { describe, expect, it } from 'vitest'
import {
  DEFAULT_SPLIT_COUNT,
  MIN_SPLIT_COUNT,
  SPLIT_COUNT_PRESETS,
  calculateSplitAmount,
  getExpenseSplitInfo,
  isValidSplitCount,
  resolveExpenseSplit,
  roundExpenseAmount
} from '~/utils/expenseSplit'

describe('expenseSplit utilities', () => {
  it('exposes consistent default split constants', () => {
    expect(MIN_SPLIT_COUNT).toBe(2)
    expect(DEFAULT_SPLIT_COUNT).toBe(2)
    expect(SPLIT_COUNT_PRESETS).toEqual([2, 3, 4, 5, 6])
  })

  it('rounds amounts to 2 decimals without IEEE-754 half-cent truncation', () => {
    expect(roundExpenseAmount(15)).toBe(15)
    expect(roundExpenseAmount(10 / 3)).toBe(3.33)
    expect(roundExpenseAmount(20 / 3)).toBe(6.67)
    expect(roundExpenseAmount(1.005)).toBe(1.01)
    expect(roundExpenseAmount(71.71 / 2)).toBe(35.86)
    expect(roundExpenseAmount(15.05 / 2)).toBe(7.53)
  })

  it('validates diner split counts as integers >= 2', () => {
    expect(isValidSplitCount(2)).toBe(true)
    expect(isValidSplitCount(3)).toBe(true)
    expect(isValidSplitCount(10)).toBe(true)

    expect(isValidSplitCount(0)).toBe(false)
    expect(isValidSplitCount(1)).toBe(false)
    expect(isValidSplitCount(-3)).toBe(false)
    expect(isValidSplitCount(2.5)).toBe(false)
    expect(isValidSplitCount(Number.NaN)).toBe(false)
    expect(isValidSplitCount(undefined)).toBe(false)
    expect(isValidSplitCount('3')).toBe(false)
  })

  it('calculates per-diner shares and rejects sub-cent or invalid inputs', () => {
    expect(calculateSplitAmount(45, 3)).toBe(15)
    expect(calculateSplitAmount(38.5, 3)).toBe(12.83)
    expect(calculateSplitAmount(20, 3)).toBe(6.67)
    expect(calculateSplitAmount(0.01, 3)).toBeUndefined()
    expect(calculateSplitAmount(0, 3)).toBeUndefined()
    expect(calculateSplitAmount(-10, 2)).toBeUndefined()
    expect(calculateSplitAmount(undefined, 2)).toBeUndefined()
    expect(calculateSplitAmount(45, 1)).toBeUndefined()
  })

  it('resolves persisted expense amounts and split metadata', () => {
    expect(resolveExpenseSplit(15.5, false, 3)).toEqual({ amount: 15.5 })
    expect(resolveExpenseSplit(45, true, 3)).toEqual({
      amount: 15,
      splitCount: 3,
      totalAmount: 45
    })
    expect(resolveExpenseSplit(38.5, true, 3)).toEqual({
      amount: 12.83,
      splitCount: 3,
      totalAmount: 38.5
    })
    expect(resolveExpenseSplit(0, true, 3)).toBeNull()
    expect(resolveExpenseSplit(45, true, 1)).toBeNull()
    expect(resolveExpenseSplit(0.01, true, 3)).toBeNull()
  })

  it('extracts split metadata and falls back to derived totals when missing', () => {
    expect(getExpenseSplitInfo({ amount: 15 })).toBeNull()
    expect(getExpenseSplitInfo({ amount: 15, splitCount: 1, totalAmount: 15 })).toBeNull()
    expect(getExpenseSplitInfo({ amount: 15, splitCount: 3, totalAmount: 45 })).toEqual({
      splitCount: 3,
      totalAmount: 45
    })
    expect(getExpenseSplitInfo({ amount: 12.83, splitCount: 3 })).toEqual({
      splitCount: 3,
      totalAmount: 38.49
    })
    expect(getExpenseSplitInfo({ amount: 0, splitCount: 3 })).toBeNull()
  })
})
