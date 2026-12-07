/**
 * Shared infrastructure for classifier-based permission systems.
 *
 * This module provides common types, schemas, and utilities used by both:
 * - bashClassifier.ts (semantic Bash command matching)
 * - yoloClassifier.ts (YOLO mode security classification)
 */

import type { BetaContentBlock } from '@anthropic-ai/sdk/resources/beta/messages.js'
import type { z } from 'zod/v4'

/**
 * Extract tool use block from message content by tool name.
 */
export function extractToolUseBlock(
  content: BetaContentBlock[],
  toolName: string,
): Extract<BetaContentBlock, { type: 'tool_use' }> | null {
  const block = content.find(b => b.type === 'tool_use' && b.name === toolName)
  if (!block || block.type !== 'tool_use') {
    return null
  }
  return block
}

/**
 * Parse and validate classifier response from tool use block.
 * Returns null if parsing fails.
 */
export function parseClassifierResponse<T>(
  toolUseBlock: Extract<BetaContentBlock, { type: 'tool_use' }>,
  schema: Pick<z.ZodType<T>, 'safeParse'>,
): T | null {
  const parseResult = schema.safeParse(toolUseBlock.input)
  if (!parseResult.success) {
    return null
  }
  return parseResult.data
}

/**
 * Extract and validate JSON structured output from message text blocks.
 * Returns null when no text block is present, or `{ rawText, parsed }` where
 * `parsed` is null when the text is invalid JSON or fails schema validation.
 */
export function parseStructuredJsonResponse<T>(
  content: BetaContentBlock[],
  schema: Pick<z.ZodType<T>, 'safeParse'>,
): { rawText: string; parsed: T | null } | null {
  const textBlock = content.find(b => b.type === 'text')
  if (!textBlock || textBlock.type !== 'text') {
    return null
  }
  let data: unknown
  try {
    data = JSON.parse(textBlock.text)
  } catch {
    return { rawText: textBlock.text, parsed: null }
  }
  const parseResult = schema.safeParse(data)
  return {
    rawText: textBlock.text,
    parsed: parseResult.success ? parseResult.data : null,
  }
}
