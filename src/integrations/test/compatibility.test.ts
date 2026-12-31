import { describe, expect, test } from 'bun:test'

import '../index.js'
import { getGateway, getModelsForGateway, getVendor } from '../index.js'
import {
  PRESET_VENDOR_MAP,
  gatewayIdForPreset,
  routeForPreset,
  vendorIdForPreset,
} from '../compatibility.js'
import { resolveProfileRoute } from '../profileResolver.js'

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

  test('preserves saved-profile compatibility routes for gateways and proxies', () => {
    expect(getVendor('atlas-cloud')).toBeUndefined()
    expect(resolveProfileRoute('atlas-cloud')).toEqual({
      vendorId: 'openai',
      gatewayId: 'atlas-cloud',
      routeId: 'atlas-cloud',
    })
    expect(resolveProfileRoute('gitlawb-opengateway')).toEqual({
      vendorId: 'openai',
      gatewayId: 'gitlawb-opengateway',
      routeId: 'gitlawb-opengateway',
    })
    expect(resolveProfileRoute('custom-anthropic')).toEqual({
      vendorId: 'anthropic',
      routeId: 'custom-anthropic',
    })
    expect(resolveProfileRoute('bedrock')).toEqual({
      vendorId: 'anthropic',
      gatewayId: 'bedrock',
      routeId: 'bedrock',
    })
    expect(resolveProfileRoute('vertex')).toEqual({
      vendorId: 'anthropic',
      gatewayId: 'vertex',
      routeId: 'vertex',
    })

    const atlasModels = getModelsForGateway('atlas-cloud')
    expect(atlasModels.length).toBeGreaterThan(0)
    expect(atlasModels.filter(model => model.vendorId === 'nearai')).toEqual([])
  })
})
