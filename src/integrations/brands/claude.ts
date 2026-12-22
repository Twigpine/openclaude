import { defineBrand } from '../define.js'

export default defineBrand({
  id: 'claude',
  label: 'Claude',
  canonicalVendorId: 'anthropic',
  defaultCapabilities: {
    supportsVision: true,
    supportsStreaming: true,
    supportsFunctionCalling: true,
    supportsJsonMode: true,
    supportsReasoning: true,
    supportsPreciseTokenCount: false,
  },
  modelIds: [
    'claude-fable-5-2',
    'claude-opus-5-6',
    'claude-sonnet-5-6',
    'claude-opus-5-5',
    'claude-sonnet-5-5',
    'claude-opus-5',
    'claude-sonnet-5',
    'claude-haiku-5-5',
    'claude-sonnet-4-6',
    'claude-opus-4-6',
    'claude-haiku-4-5',
  ],
})
