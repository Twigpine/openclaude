import type { BetaUsage as Usage } from '@anthropic-ai/sdk/resources/beta/messages/messages.mjs'

import { calculateKnownUSDCost } from '../../utils/modelCost.js'
import { getModelPricingOverride } from '../../utils/settings/modelPricing.js'
import type { UsageRollupRow } from './types.js'

/**
 * Estimated USD cost of a rollup row, or null when the model has no known
 * price. Local endpoints are priced too when the user configured a price,
 * since a localhost URL can be a proxy to a paid provider.
 */
export function estimateUsageRowCostUSD(row: UsageRollupRow): number | null {
  const usage = {
    input_tokens: row.input,
    output_tokens: row.output,
    cache_read_input_tokens: row.cacheRead,
    cache_creation_input_tokens: row.cacheWrite,
    server_tool_use: { web_search_requests: row.webSearch },
    ...(row.fast && { speed: 'fast' }),
  } as Usage
  // An exact modelPricing override replaces the price that was stored when
  // the row was built. Without an override, the stored per-request total
  // keeps Haiku 5.5's 100K threshold from being applied to a sum.
  if (
    typeof row.costUSD === 'number' &&
    getModelPricingOverride(row.model) === undefined
  ) {
    return row.costUSD
  }
  return (
    calculateKnownUSDCost(row.model, usage, {
      recordedSpeed: true,
      requestCount: row.requests,
    }) ?? null
  )
}
