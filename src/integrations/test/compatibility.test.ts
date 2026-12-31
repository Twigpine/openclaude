import { describe, expect, test } from 'bun:test'

import '../index.js'
import { getGateway, getVendor } from '../index.js'
import {
  PRESET_VENDOR_MAP,
  gatewayIdForPreset,
  routeForPreset,
  vendorIdForPreset,
} from '../compatibility.js'

describe('compatibility mappings', () => {
  test('every registered preset maps uniquely to an existing vendor and optional gateway', () => {
    const presets = PRESET_VENDOR_MAP.map(mapping => mapping.preset)
    expect(new Set(presets).size).toBe(presets.length)

    for (const preset of presets) {
      const vendorId = vendorIdForPreset(preset)
      const gatewayId = gatewayIdForPreset(preset)
      const route = routeForPreset(preset)

      expect(getVendor(vendorId)?.id).toBe(vendorId)
      if (gatewayId) {
        expect(getGateway(gatewayId)?.id).toBe(gatewayId)
      }

      expect(route.vendorId).toBe(vendorId)
      expect(route.gatewayId).toBe(gatewayId)
      expect(route.routeId).toBe(
        preset === 'custom-anthropic' ? 'custom-anthropic' : gatewayId ?? vendorId,
      )
    }
  })
})
