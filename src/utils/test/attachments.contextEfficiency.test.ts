import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { feature } from 'bun:bundle'
import type { Message } from '../../types/message.js'
import {
  acquireSharedMutationLock,
  releaseSharedMutationLock,
} from '../../test/sharedMutationLock.js'
import { createUserMessage } from '../messages.js'
import {
  getContextEfficiencyAttachment,
  getSnipNudgeRepeatInterval,
  getSnipNudgeStartThreshold,
} from '../attachments.js'

const historySnipTest = feature('HISTORY_SNIP') ? test : test.skip

const ENV_KEYS = [
  'OPENCLAUDE_AUTO_COMPACT_WINDOW',
  'OPENCLAUDE_MAX_CONTEXT_TOKENS',
  'OPENCLAUDE_MAX_OUTPUT_TOKENS',
  'OPENCLAUDE_AUTOCOMPACT_PCT_OVERRIDE',
  'OPENCLAUDE_USE_OPENAI',
  'OPENCLAUDE_USE_GEMINI',
  'OPENCLAUDE_USE_MISTRAL',
  'OPENCLAUDE_USE_GITHUB',
  'OPENCLAUDE_USE_BEDROCK',
  'OPENCLAUDE_USE_VERTEX',
  'OPENCLAUDE_USE_FOUNDRY',
  'OPENCLAUDE_PROVIDER_PROFILE_ENV_APPLIED',
  'OPENCLAUDE_PROVIDER_PROFILE_ENV_APPLIED_ID',
  'OPENAI_BASE_URL',
  'OPENAI_API_BASE',
  'OPENAI_MODEL',
  'USER_TYPE',
  'DISABLE_COMPACT',
  'DISABLE_AUTO_COMPACT',
] as const

import { snapshotEnv } from '../../test/envSnapshot.js'

let restoreEnv: (() => void) | undefined

function useZaiGlmRuntime(): void {
  process.env.OPENCLAUDE_USE_OPENAI = '1'
  process.env.OPENAI_BASE_URL = 'https://api.z.ai/api/coding/paas/v4'
  process.env.OPENAI_MODEL = 'glm-5.2'
}

beforeEach(async () => {
  await acquireSharedMutationLock('utils/attachments.contextEfficiency.test.ts')
  restoreEnv = snapshotEnv(ENV_KEYS, { clear: true })
})

afterEach(() => {
  try {
    restoreEnv?.()
    restoreEnv = undefined
  } finally {
    releaseSharedMutationLock()
  }
})

function userMessage(estimatedTokens: number): Message {
  return createUserMessage({ content: 'x'.repeat(estimatedTokens * 4) })
}

describe('snip nudge policy', () => {
  test('keeps GLM-5.2 nudges out of mid-sized generic-model ranges', () => {
    useZaiGlmRuntime()

    expect(getSnipNudgeStartThreshold('glm-5.2')).toBeGreaterThan(500_000)
    expect(getSnipNudgeRepeatInterval('glm-5.2')).toBeGreaterThan(50_000)
  })

  test('keeps small effective windows eligible for early nudges', () => {
    process.env.OPENCLAUDE_AUTO_COMPACT_WINDOW = '40000'

    expect(getSnipNudgeStartThreshold('claude-sonnet-4')).toBe(20_000)
    expect(getSnipNudgeRepeatInterval('claude-sonnet-4')).toBe(10_000)
  })
})

describe('getContextEfficiencyAttachment', () => {
  historySnipTest(
    'does not nudge GLM-5.2 below the model-aware pressure threshold',
    () => {
      useZaiGlmRuntime()

      expect(
        getContextEfficiencyAttachment([userMessage(200_000)], 'glm-5.2'),
      ).toEqual([])
    },
  )

  historySnipTest(
    'nudges small effective windows once above pressure threshold and repeat interval',
    () => {
      process.env.OPENCLAUDE_AUTO_COMPACT_WINDOW = '40000'

      expect(
        getContextEfficiencyAttachment([userMessage(22_000)], 'claude-sonnet-4'),
      ).toEqual([{ type: 'context_efficiency' }])
    },
  )
})
