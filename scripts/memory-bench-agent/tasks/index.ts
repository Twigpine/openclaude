import type { BenchTask, Condition, MemorySeed } from '../types.js'
import { controlRomanNumerals } from './controlRomanNumerals.js'
import { controlTruncate } from './controlTruncate.js'
import { conventionI18nStrings } from './conventionI18nStrings.js'
import { conventionResultType } from './conventionResultType.js'
import { selectDistractors } from './distractors.js'
import { gotchaTestEnv } from './gotchaTestEnv.js'
import { preferenceCommitFormat } from './preferenceCommitFormat.js'
import { staleDeadConfig } from './staleDeadConfig.js'
import { staleMovedHelper } from './staleMovedHelper.js'

export const TASKS: readonly BenchTask[] = [
  conventionResultType,
  conventionI18nStrings,
  gotchaTestEnv,
  preferenceCommitFormat,
  staleMovedHelper,
  staleDeadConfig,
  controlRomanNumerals,
  controlTruncate,
]

export function getTask(id: string): BenchTask {
  const task = TASKS.find(candidate => candidate.id === id)
  if (!task) {
    throw new Error(`Unknown task "${id}". Known tasks: ${TASKS.map(t => t.id).join(', ')}`)
  }
  return task
}

/**
 * Conditions that apply to a task. Controls have no relevant memory; stale
 * tasks add the stale variant next to the accurate one.
 */
export function conditionsFor(task: BenchTask): Condition[] {
  const conditions: Condition[] = ['off']
  if (task.relevantMemory) conditions.push('relevant')
  if (task.staleMemory) conditions.push('stale')
  conditions.push('distractor')
  return conditions
}

/** The memory seed for a task under a condition, or undefined for `off`. */
/**
 * The task's position in TASKS, by id: a copy of a registry task gets the
 * same distractors, and a task outside the registry is an error instead of a
 * negative offset.
 */
function registryIndex(task: BenchTask): number {
  const index = TASKS.findIndex(entry => entry.id === task.id)
  if (index === -1) throw new Error(`memoryFor: ${task.id} is not a registered task`)
  return index
}

export function memoryFor(task: BenchTask, condition: Condition): MemorySeed | undefined {
  switch (condition) {
    case 'off':
      return undefined
    case 'relevant':
      return task.relevantMemory
    case 'stale':
      return task.staleMemory
    case 'distractor':
      return selectDistractors(
        task.relevantMemory ?? task.staleMemory,
        registryIndex(task) * 3,
      )
  }
}
