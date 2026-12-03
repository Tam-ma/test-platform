import { describe, it, expect } from 'vitest'
import { calculateCost, formatCost } from './model-config.service'
import type { SelectLLMModel } from '../db/schema'

const model = (input: number | null, output: number | null) =>
  ({ inputPricePer1M: input, outputPricePer1M: output }) as SelectLLMModel

describe('cost of a request', () => {
  it('uses the list price in micro-dollars per 1M tokens', () => {
    expect(calculateCost(model(3_000_000, 15_000_000), 1_000_000, 100_000)).toEqual({
      inputCostUsd: 3_000_000,
      outputCostUsd: 1_500_000,
      totalCostUsd: 4_500_000,
    })
  })

  it('is unknown, not zero, when the price is unknown', () => {
    expect(calculateCost(model(null, null), 1_000, 1_000)).toEqual({
      inputCostUsd: null,
      outputCostUsd: null,
      totalCostUsd: null,
    })
    expect(formatCost(null)).toBe('unknown')
    expect(formatCost(4_500_000)).toBe('$4.500000')
  })
})
