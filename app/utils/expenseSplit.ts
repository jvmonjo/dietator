export const DEFAULT_SPLIT_COUNT = 2
export const MIN_SPLIT_COUNT = 2
export const SPLIT_COUNT_PRESETS = [2, 3, 4, 5, 6] as const

export interface ExpenseSplitResolution {
  amount: number
  splitCount?: number
  totalAmount?: number
}

export interface ExpenseSplitInfo {
  splitCount: number
  totalAmount: number
}

/**
 * Round monetary values to two decimal places while compensating for binary
 * floating-point representation drift near half-cent boundaries.
 */
export const roundExpenseAmount = (value: number): number => {
  const scaled = value * 100
  return Math.round(scaled + Math.sign(scaled) * Number.EPSILON * Math.max(1, Math.abs(scaled)) * 2) / 100
}

/** Return true when `value` is a valid diner count (an integer >= MIN_SPLIT_COUNT). */
export const isValidSplitCount = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= MIN_SPLIT_COUNT

/** Compute one diner's rounded share for a positive total amount and valid split count. */
export const calculateSplitAmount = (
  totalAmount?: number,
  splitCount?: number
): number | undefined => {
  if (typeof totalAmount !== 'number' || !Number.isFinite(totalAmount) || totalAmount <= 0) {
    return undefined
  }
  if (!isValidSplitCount(splitCount)) return undefined

  const share = roundExpenseAmount(totalAmount / splitCount)
  return share > 0 ? share : undefined
}

/**
 * Resolve the persisted amount and optional split metadata for an expense form submission.
 * Returns null when the input amount or split configuration is invalid.
 */
export const resolveExpenseSplit = (
  inputAmount: number,
  isSplit: boolean,
  splitCount?: number
): ExpenseSplitResolution | null => {
  if (!Number.isFinite(inputAmount) || inputAmount <= 0) return null

  if (!isSplit) {
    return { amount: inputAmount }
  }

  const share = calculateSplitAmount(inputAmount, splitCount)
  if (share === undefined || !isValidSplitCount(splitCount)) return null

  return {
    amount: share,
    splitCount,
    totalAmount: roundExpenseAmount(inputAmount)
  }
}

/**
 * Extract normalized split metadata from an expense record, falling back to
 * `amount * splitCount` when `totalAmount` is missing on older or partial payloads.
 */
export const getExpenseSplitInfo = (expense: {
  amount: number
  splitCount?: number
  totalAmount?: number
}): ExpenseSplitInfo | null => {
  if (!isValidSplitCount(expense.splitCount)) return null

  const hasValidTotal =
    typeof expense.totalAmount === 'number' &&
    Number.isFinite(expense.totalAmount) &&
    expense.totalAmount > 0

  const totalAmount = hasValidTotal
    ? roundExpenseAmount(expense.totalAmount!)
    : (typeof expense.amount === 'number' && Number.isFinite(expense.amount) && expense.amount > 0
        ? roundExpenseAmount(expense.amount * expense.splitCount)
        : 0)

  if (totalAmount <= 0) return null

  return {
    splitCount: expense.splitCount,
    totalAmount
  }
}
