import { isOpenRouterUrl } from './openrouterAttribution.js'

/**
 * True for Claude models served by OpenRouter. They only cache when the request
 * asks for it, unlike the OpenAI, Grok or DeepSeek models there
 * (https://openrouter.ai/docs/features/prompt-caching). `~anthropic/` is
 * OpenRouter's prefix for floating aliases such as
 * `~anthropic/claude-sonnet-latest`.
 */
export function isOpenRouterClaudeModel(
  baseUrl: string | undefined,
  model: string,
): boolean {
  return isOpenRouterUrl(baseUrl) && /^~?anthropic\/claude-/i.test(model.trim())
}

function hasCacheMarker(blocks: unknown): boolean {
  return (
    Array.isArray(blocks) &&
    blocks.some(
      block => block && typeof block === 'object' && 'cache_control' in block,
    )
  )
}

/**
 * Whether the Anthropic-format params carry a cache_control marker, meaning the
 * query layer decided this request is worth caching.
 */
export function requestsPromptCaching(params: {
  system?: unknown
  messages: unknown
}): boolean {
  return (
    hasCacheMarker(params.system) ||
    (Array.isArray(params.messages) &&
      params.messages.some(message => hasCacheMarker(message?.content)))
  )
}
