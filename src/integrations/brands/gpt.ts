import { defineBrand } from '../define.js'
import gptModels from '../models/gpt.js'

export default defineBrand({
  id: 'gpt',
  label: 'GPT',
  canonicalVendorId: 'openai',
  defaultCapabilities: {
    supportsVision: true,
    supportsStreaming: true,
    supportsFunctionCalling: true,
    supportsJsonMode: true,
    supportsReasoning: false,
    supportsPreciseTokenCount: true,
  },
  modelIds: gptModels.map(model => model.id),
})
