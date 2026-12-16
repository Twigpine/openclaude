export const GPT_6_LUNA_MODEL = 'gpt-6-luna'

export function isDefaultOrDirectOpenAIBaseUrl(baseUrl: string | undefined): boolean {
  if (!baseUrl) return true
  try {
    const hostname = new URL(baseUrl).hostname.toLowerCase()
    return hostname === 'api.openai.com' || hostname.endsWith('.api.openai.com')
  } catch {
    return false
  }
}

// The legacy OpenAI category also covers compatible gateways and local servers.
export function getOpenAIFallbackModel(
  baseUrl: string | undefined,
  gatewayModel = 'gpt-4o',
): string {
  return isDefaultOrDirectOpenAIBaseUrl(baseUrl) ? GPT_6_LUNA_MODEL : gatewayModel
}
