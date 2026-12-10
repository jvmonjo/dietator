import { describe, expect, it } from 'vitest'
import {
  CATEGORY_COLORS,
  categoryCountsTowardBalance,
  getExpenseCategoryBadge,
  resolveExpenseCategory
} from '../../app/utils/expenseCategories'

describe('expense categories', () => {
  it('only diet counts toward the balance', () => {
    expect(categoryCountsTowardBalance('diet')).toBe(true)
    expect(categoryCountsTowardBalance('parking')).toBe(false)
    expect(categoryCountsTowardBalance('gas')).toBe(false)
    expect(categoryCountsTowardBalance('tolls')).toBe(false)
    expect(categoryCountsTowardBalance('other')).toBe(false)
  })

  it('uses the explicit category when present', () => {
    expect(resolveExpenseCategory({ category: 'parking' })).toBe('parking')
    expect(resolveExpenseCategory({ category: 'diet', excludeFromBalance: true })).toBe('diet')
  })

  it('migrates legacy records without a category', () => {
    // No flags → defaults to diet (previous behaviour: everything counted).
    expect(resolveExpenseCategory({})).toBe('diet')
    // Legacy excludeFromBalance → mapped to "other" (still excluded from balance).
    expect(resolveExpenseCategory({ excludeFromBalance: true })).toBe('other')
    expect(resolveExpenseCategory({ excludeFromBalance: false })).toBe('diet')
  })

  it('returns badge metadata for diet and legacy expenses', () => {
    const expectedDietBadge = {
      category: 'diet',
      labelKey: 'expenses.categories.diet',
      color: 'primary'
    }
    expect(getExpenseCategoryBadge({ category: 'diet' })).toEqual(expectedDietBadge)
    expect(getExpenseCategoryBadge({})).toEqual(expectedDietBadge)
    expect(getExpenseCategoryBadge({ excludeFromBalance: false })).toEqual(expectedDietBadge)
    expect(getExpenseCategoryBadge({ excludeFromBalance: true })).toEqual({
      category: 'other',
      labelKey: 'expenses.categories.other',
      color: 'neutral'
    })
  })

  it('returns badge metadata for every non-diet category', () => {
    const nonDietCategories = ['parking', 'gas', 'tolls', 'other'] as const
    for (const category of nonDietCategories) {
      expect(getExpenseCategoryBadge({ category })).toEqual({
        category,
        labelKey: `expenses.categories.${category}`,
        color: CATEGORY_COLORS[category]
      })
    }
  })
})
