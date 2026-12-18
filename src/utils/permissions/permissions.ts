import { feature } from 'bun:bundle'
import { APIUserAbortError } from '@anthropic-ai/sdk'
import { PRODUCT_DISPLAY_NAME } from '../../constants/product.js'
import type { CanUseToolFn } from '../../hooks/useCanUseTool.js'
import {
  getToolNameForPermissionCheck,
  mcpInfoFromString,
} from '../../services/mcp/mcpStringUtils.js'
import type { Tool, ToolPermissionContext, ToolUseContext } from '../../Tool.js'
import {
  AGENT_TOOL_NAME,
  ONE_SHOT_BUILTIN_AGENT_TYPES,
} from '../../tools/AgentTool/constants.js'
import { shouldUseSandbox } from '../../tools/BashTool/shouldUseSandbox.js'
import { BASH_TOOL_NAME } from '../../tools/BashTool/toolName.js'
import { EXIT_PLAN_MODE_V2_TOOL_NAME } from '../../tools/ExitPlanModeTool/constants.js'
import { FILE_EDIT_TOOL_NAME } from '../../tools/FileEditTool/constants.js'
import { FILE_WRITE_TOOL_NAME } from '../../tools/FileWriteTool/constants.js'
import { NOTEBOOK_EDIT_TOOL_NAME } from '../../tools/NotebookEditTool/constants.js'
import { isPowerShellCommandReadOnly } from '../../tools/PowerShellTool/readOnlyValidation.js'
import { POWERSHELL_TOOL_NAME } from '../../tools/PowerShellTool/toolName.js'
import { REPL_TOOL_NAME } from '../../tools/REPLTool/constants.js'
import { SEND_MESSAGE_TOOL_NAME } from '../../tools/SendMessageTool/constants.js'
import type { AssistantMessage } from '../../types/message.js'
import { extractOutputRedirections } from '../bash/commands.js'
import { getAutoModeEndpointTrust } from '../betas.js'
import { logForDebugging } from '../debug.js'
import { AbortError, toError } from '../errors.js'
import { logError } from '../log.js'
import { requestAbort } from '../interruptionTrace.js'
import { SandboxManager } from '../sandbox/sandbox-adapter.js'
import {
  getSettingSourceDisplayNameLowercase,
  SETTING_SOURCES,
} from '../settings/constants.js'
import { plural } from '../stringUtils.js'
import {
  type PermissionMode,
  permissionModeTitle,
} from './PermissionMode.js'
import type {
  PermissionAllowDecision,
  PermissionAskDecision,
  PermissionDecision,
  PermissionDecisionReason,
  PermissionDenyDecision,
  PermissionResult,
} from './PermissionResult.js'
import type {
  PermissionBehavior,
  PermissionRule,
  PermissionRuleSource,
  PermissionRuleValue,
} from './PermissionRule.js'
import {
  applyPermissionUpdate,
  applyPermissionUpdates,
  filterPermissionRequestHookUpdates,
  persistPermissionUpdates,
} from './PermissionUpdate.js'
import type {
  PermissionUpdate,
  PermissionUpdateDestination,
} from './PermissionUpdateSchema.js'
import {
  permissionRuleValueFromString,
  permissionRuleValueToString,
} from './permissionRuleParser.js'
import {
  deletePermissionRuleFromSettings,
  type PermissionRuleFromEditableSettings,
  shouldAllowManagedPermissionRulesOnly,
} from './permissionsLoader.js'

/* eslint-disable @typescript-eslint/no-require-imports */
const classifierDecisionModule = feature('TRANSCRIPT_CLASSIFIER')
  ? (require('./classifierDecision.js') as typeof import('./classifierDecision.js'))
  : null
const autoModeStateModule = feature('TRANSCRIPT_CLASSIFIER')
  ? (require('./autoModeState.js') as typeof import('./autoModeState.js'))
  : null

function applyPermissionUpdatesToLiveContext(
  context: ToolPermissionContext,
  updates: PermissionUpdate[],
): ToolPermissionContext {
  const { applyPermissionUpdatesToLiveContext: applyLiveUpdates } =
    require('./permissionSetup.js') as typeof import('./permissionSetup.js')
  return applyLiveUpdates(context, updates)
}

function isActivePlanFileForContext(
  path: string,
  agentId: ToolUseContext['agentId'],
): boolean {
  const { isActiveSessionPlanFile } =
    require('./filesystem.js') as typeof import('./filesystem.js')
  return isActiveSessionPlanFile(path, agentId)
}

function hasWriteBoundary(tool: Tool): boolean {
  return (
    (tool.name === FILE_WRITE_TOOL_NAME ||
      tool.name === FILE_EDIT_TOOL_NAME ||
      tool.name === NOTEBOOK_EDIT_TOOL_NAME) &&
    getInitialSettings().permissions?.blockWritesOutsideWorkingDirectories ===
      true
  )
}

// Apply the same boundary on early returns and approvals that can replace
// the input after tool.checkPermissions has already run.
export function checkWriteBoundaryForAskRule(
  tool: Tool,
  input: { [key: string]: unknown },
  toolPermissionContext: ToolPermissionContext | undefined,
): PermissionDenyDecision | null {
  if (!hasWriteBoundary(tool)) {
    return null
  }
  if (!toolPermissionContext) {
    return {
      behavior: 'deny',
      message: `Cannot verify the working directories for ${tool.name} while permissions.blockWritesOutsideWorkingDirectories is enabled.`,
      decisionReason: {
        type: 'workingDir',
        reason: 'Permission context is unavailable',
      },
    }
  }
  const parsed = tool.inputSchema.safeParse(input)
  if (!parsed.success) {
    return {
      behavior: 'deny',
      message: `Cannot verify the working directories for ${tool.name} because its input does not match the tool schema.`,
      decisionReason: {
        type: 'workingDir',
        reason: 'Input failed schema validation',
      },
    }
  }
  const { checkWriteBoundaryForTool } =
    require('./filesystem.js') as typeof import('./filesystem.js')
  return checkWriteBoundaryForTool(tool, parsed.data, toolPermissionContext)
}

export function enforceForcedAllowWriteBoundary(
  tool: Tool,
  input: Record<string, unknown>,
  context: ToolUseContext,
  decision: PermissionDecision,
): PermissionDecision {
  if (decision.behavior !== 'allow' || !hasWriteBoundary(tool)) {
    return decision
  }
  return (
    checkWriteBoundaryForAskRule(
      tool,
      decision.updatedInput ?? input,
      context.getAppState?.().toolPermissionContext,
    ) ?? decision
  )
}

/** Give automatic hooks a chance to answer before a prompt denial stands. */
export async function resolvePermissionPromptSuppression(
  tool: Tool,
  input: Record<string, unknown>,
  context: ToolUseContext,
  toolUseID: string,
  decision: PermissionDecision,
): Promise<PermissionDecision> {
  const result = decision.behavior === 'ask'
    ? suppressPromptIfConfigured(tool, decision)
    : decision
  const ask = getSuppressedPermissionAsk(result)
  if (!ask) return result

  const hookDecision = await runPermissionRequestHooksForHeadlessAgent(
    tool,
    ask.updatedInput ?? input,
    toolUseID,
    context,
    context.getAppState().toolPermissionContext.mode,
    ask.suggestions,
  )
  return hookDecision ?? result
}

function commitPermissionRequestUpdates(
  context: ToolUseContext,
  updates: PermissionUpdate[],
): void {
  if (!updates.length) return

  context.setAppState(prev => {
    const toolPermissionContext = applyPermissionUpdatesToLiveContext(
      prev.toolPermissionContext,
      updates,
    )
    return prev.toolPermissionContext === toolPermissionContext
      ? prev
      : { ...prev, toolPermissionContext }
  })
  persistPermissionUpdates(updates)
}

/** Finish validation before publishing updates bundled with a write approval. */
export async function revalidatePermissionRequestAllow(
  tool: Tool,
  originalInput: Record<string, unknown>,
  finalInput: Record<string, unknown>,
  context: ToolUseContext,
  planModeWasActive: boolean,
  updates: PermissionUpdate[],
): Promise<PermissionDecision | null> {
  if (!hasWriteBoundary(tool)) {
    commitPermissionRequestUpdates(context, updates)
    return revalidatePlanModePermissionAllowWithRaceGuard(
      tool,
      originalInput,
      finalInput,
      context,
      planModeWasActive || context.getAppState().toolPermissionContext.mode === 'plan',
    )
  }

  const updatesForContext = (permissionContext: ToolPermissionContext) =>
    filterPermissionRequestHookUpdates(
      updates,
      planModeWasActive || permissionContext.mode === 'plan',
    )
  // Re-evaluate against live state on every read, so an unrelated directory
  // removal during plan validation is visible before the updates are committed.
  const stagedContext: ToolUseContext =
    updates.length === 0
      ? context
      : {
          ...context,
          getAppState: () => {
            const state = context.getAppState()
            return {
              ...state,
              toolPermissionContext: applyPermissionUpdates(
                state.toolPermissionContext,
                updatesForContext(state.toolPermissionContext),
              ),
            }
          },
        }
  const initialBoundary = checkWriteBoundaryForAskRule(
    tool,
    finalInput,
    stagedContext.getAppState().toolPermissionContext,
  )
  if (initialBoundary) return initialBoundary

  const planDecision = await revalidatePlanModePermissionAllowWithRaceGuard(
    tool,
    originalInput,
    finalInput,
    stagedContext,
    planModeWasActive ||
      stagedContext.getAppState().toolPermissionContext.mode === 'plan',
  )
  const liveContext = context.getAppState().toolPermissionContext
  const finalUpdates = updatesForContext(liveContext)
  const finalBoundary = checkWriteBoundaryForAskRule(
    tool,
    finalInput,
    applyPermissionUpdates(liveContext, finalUpdates),
  )
  if (finalBoundary) return finalBoundary

  // A deliberate mode transition still stands when only plan mode rejects
  // the tool input. A boundary denial rejects the whole bundled approval.
  commitPermissionRequestUpdates(context, finalUpdates)
  return planDecision
}

// permissions.denyInsteadOfPrompting: a decision that survives to a user
// prompt becomes a deny. Shared by the tail check in
// hasPermissionsToUseToolWithModeHandling and by early returns (whole-tool
// ask rules, auto-mode fallbacks to manual approval) that would otherwise
// bypass it.
export const DENY_INSTEAD_OF_PROMPTING_REASON =
  'permissions.denyInsteadOfPrompting is enabled'

// Keep the effective request available to local hook dispatch without adding
// approval input or suggestions to the serialized denial.
const suppressedPermissionAsk = Symbol('suppressedPermissionAsk')
type SuppressionDeny = PermissionDenyDecision & {
  [suppressedPermissionAsk]: PermissionAskDecision
}

export function getSuppressedPermissionAsk(
  decision: PermissionDecision,
): PermissionAskDecision | undefined {
  return suppressedPermissionAsk in decision
    ? (decision as SuppressionDeny)[suppressedPermissionAsk]
    : undefined
}

export function suppressPromptIfConfigured<T extends PermissionDecision>(
  tool: Tool,
  res: T,
): PermissionDenyDecision | T {
  if (res.behavior !== 'ask' || !getInitialSettings().permissions?.denyInsteadOfPrompting) {
    return res
  }
  const denial: SuppressionDeny = {
    behavior: 'deny',
    decisionReason: {
      type: 'other',
      reason: DENY_INSTEAD_OF_PROMPTING_REASON,
    },
    message: `${tool.name} requires permission, but ${DENY_INSTEAD_OF_PROMPTING_REASON}`,
    [suppressedPermissionAsk]: res,
  }
  return denial
}

import {
  addToTurnClassifierDuration,
  getTotalCacheCreationInputTokens,
  getTotalCacheReadInputTokens,
  getTotalInputTokens,
  getTotalOutputTokens,
} from '../../bootstrap/state.js'
import { getFeatureValue_CACHED_WITH_REFRESH } from '../../services/analytics/growthbook.js'
import {
  type AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
  logEvent,
} from '../../services/analytics/index.js'
import { sanitizeToolNameForAnalytics } from '../../services/analytics/metadata.js'
import {
  clearClassifierChecking,
  setClassifierChecking,
} from '../classifierApprovals.js'
import { isInProtectedNamespace } from '../envUtils.js'
import { executePermissionRequestHooks } from '../hooks.js'
import { getInitialSettings } from '../settings/settings.js'
import {
  AUTO_REJECT_MESSAGE,
  buildClassifierUnavailableMessage,
  buildYoloRejectionMessage,
  DONT_ASK_REJECT_MESSAGE,
} from '../messages.js'
import { calculateCostFromTokens } from '../modelCost.js'
/* eslint-enable @typescript-eslint/no-require-imports */
import { jsonStringify } from '../slowOperations.js'
import {
  createDenialTrackingState,
  DENIAL_LIMITS,
  type DenialTrackingState,
  recordDenial,
  recordSuccess,
  shouldFallbackToPrompting,
} from './denialTracking.js'
import {
  classifyYoloAction,
  formatActionForClassifier,
  isJsonlTranscriptEnabled,
  MAX_CLASSIFIER_BLOCK_VALUE_CHARS,
} from './yoloClassifier.js'

const PERMISSION_RULE_SOURCES = [
  ...SETTING_SOURCES,
  'cliArg',
  'command',
  'session',
] as const satisfies readonly PermissionRuleSource[]

export function permissionRuleSourceDisplayString(
  source: PermissionRuleSource,
): string {
  return getSettingSourceDisplayNameLowercase(source)
}

export function getAllowRules(
  context: ToolPermissionContext,
): PermissionRule[] {
  return PERMISSION_RULE_SOURCES.flatMap(source =>
    (context.alwaysAllowRules[source] || []).map(ruleString => ({
      source,
      ruleBehavior: 'allow',
      ruleValue: permissionRuleValueFromString(ruleString),
    })),
  )
}

/**
 * Creates a permission request message that explain the permission request
 */
export function createPermissionRequestMessage(
  toolName: string,
  decisionReason?: PermissionDecisionReason,
): string {
  // Handle different decision reason types
  if (decisionReason) {
    if (
      (feature('BASH_CLASSIFIER') || feature('TRANSCRIPT_CLASSIFIER')) &&
      decisionReason.type === 'classifier'
    ) {
      return `Classifier '${decisionReason.classifier}' requires approval for this ${toolName} command: ${decisionReason.reason}`
    }
    switch (decisionReason.type) {
      case 'hook': {
        const hookMessage = decisionReason.reason
          ? `Hook '${decisionReason.hookName}' blocked this action: ${decisionReason.reason}`
          : `Hook '${decisionReason.hookName}' requires approval for this ${toolName} command`
        return hookMessage
      }
      case 'rule': {
        const ruleString = permissionRuleValueToString(
          decisionReason.rule.ruleValue,
        )
        const sourceString = permissionRuleSourceDisplayString(
          decisionReason.rule.source,
        )
        return `Permission rule '${ruleString}' from ${sourceString} requires approval for this ${toolName} command`
      }
      case 'subcommandResults': {
        const needsApproval: string[] = []
        for (const [cmd, result] of decisionReason.reasons) {
          if (result.behavior === 'ask' || result.behavior === 'passthrough') {
            // Strip output redirections for display to avoid showing filenames as commands
            // Only do this for Bash tool to avoid affecting other tools
            if (toolName === 'Bash') {
              const { commandWithoutRedirections, redirections } =
                extractOutputRedirections(cmd)
              // Only use stripped version if there were actual redirections
              const displayCmd =
                redirections.length > 0 ? commandWithoutRedirections : cmd
              needsApproval.push(displayCmd)
            } else {
              needsApproval.push(cmd)
            }
          }
        }
        if (needsApproval.length > 0) {
          const n = needsApproval.length
          return `This ${toolName} command contains multiple operations. The following ${plural(n, 'part')} ${plural(n, 'requires', 'require')} approval: ${needsApproval.join(', ')}`
        }
        return `This ${toolName} command contains multiple operations that require approval`
      }
      case 'permissionPromptTool':
        return `Tool '${decisionReason.permissionPromptToolName}' requires approval for this ${toolName} command`
      case 'sandboxOverride':
        return 'Run outside of the sandbox'
      case 'workingDir':
        return decisionReason.reason
      case 'safetyCheck':
      case 'other':
        return decisionReason.reason
      case 'mode': {
        const modeTitle = permissionModeTitle(decisionReason.mode)
        return `Current permission mode (${modeTitle}) requires approval for this ${toolName} command`
      }
      case 'asyncAgent':
        return decisionReason.reason
    }
  }

  // Default message without listing allowed commands
  const message = `${PRODUCT_DISPLAY_NAME} requested permissions to use ${toolName}, but you haven't granted it yet.`

  return message
}

export function getDenyRules(context: ToolPermissionContext): PermissionRule[] {
  const rules = PERMISSION_RULE_SOURCES.flatMap<PermissionRule>(source =>
    (context.alwaysDenyRules[source] || []).map(ruleString => ({
      source,
      ruleBehavior: 'deny',
      ruleValue: permissionRuleValueFromString(ruleString),
    })),
  )
  return context.workspaceDenyRules ? rules.concat(context.workspaceDenyRules) : rules
}

export function getAskRules(context: ToolPermissionContext): PermissionRule[] {
  return PERMISSION_RULE_SOURCES.flatMap(source =>
    (context.alwaysAskRules[source] || []).map(ruleString => ({
      source,
      ruleBehavior: 'ask',
      ruleValue: permissionRuleValueFromString(ruleString),
    })),
  )
}

/**
 * Check if the entire tool matches a rule
 * For example, this matches "Bash" but not "Bash(prefix:*)" for BashTool
 * This also matches MCP tools with a server name, e.g. the rule "mcp__server1"
 */
function toolMatchesRule(
  tool: Pick<Tool, 'name' | 'mcpInfo'>,
  rule: PermissionRule,
): boolean {
  // Rule must not have content to match the entire tool
  if (rule.ruleValue.ruleContent !== undefined) {
    return false
  }

  // MCP tools are matched by their fully qualified mcp__server__tool name. In
  // skip-prefix mode (CLAUDE_AGENT_SDK_MCP_NO_PREFIX), MCP tools have unprefixed
  // display names (e.g., "Write") that collide with builtin names; rules targeting
  // builtins should not match their MCP replacements.
  const nameForRuleMatch = getToolNameForPermissionCheck(tool)

  // Direct tool name match
  if (rule.ruleValue.toolName === nameForRuleMatch) {
    return true
  }

  // MCP server-level permission: rule "mcp__server1" matches tool "mcp__server1__tool1"
  // Also supports wildcard: rule "mcp__server1__*" matches all tools from server1
  const ruleInfo = mcpInfoFromString(rule.ruleValue.toolName)
  const toolInfo = mcpInfoFromString(nameForRuleMatch)

  return (
    ruleInfo !== null &&
    toolInfo !== null &&
    (ruleInfo.toolName === undefined || ruleInfo.toolName === '*') &&
    ruleInfo.serverName === toolInfo.serverName
  )
}

/**
 * Check if the entire tool is listed in the always allow rules
 * For example, this finds "Bash" but not "Bash(prefix:*)" for BashTool
 */
export function toolAlwaysAllowedRule(
  context: ToolPermissionContext,
  tool: Pick<Tool, 'name' | 'mcpInfo'>,
): PermissionRule | null {
  return (
    getAllowRules(context).find(rule => toolMatchesRule(tool, rule)) || null
  )
}

/**
 * Check if the tool is listed in the always deny rules
 */
export function getDenyRuleForTool(
  context: ToolPermissionContext,
  tool: Pick<Tool, 'name' | 'mcpInfo'>,
): PermissionRule | null {
  return getDenyRules(context).find(rule => toolMatchesRule(tool, rule)) || null
}

/**
 * Check if the tool is listed in the always ask rules
 */
export function getAskRuleForTool(
  context: ToolPermissionContext,
  tool: Pick<Tool, 'name' | 'mcpInfo'>,
): PermissionRule | null {
  return getAskRules(context).find(rule => toolMatchesRule(tool, rule)) || null
}

/**
 * Check if a specific agent is denied via Agent(agentType) syntax.
 * For example, Agent(Explore) would deny the Explore agent.
 */
export function getDenyRuleForAgent(
  context: ToolPermissionContext,
  agentToolName: string,
  agentType: string,
): PermissionRule | null {
  return (
    getDenyRules(context).find(
      rule =>
        rule.ruleValue.toolName === agentToolName &&
        rule.ruleValue.ruleContent === agentType,
    ) || null
  )
}

/**
 * Filter agents to exclude those that are denied via Agent(agentType) syntax.
 */
export function filterDeniedAgents<T extends { agentType: string }>(
  agents: T[],
  context: ToolPermissionContext,
  agentToolName: string,
): T[] {
  // Parse deny rules once and collect Agent(x) contents into a Set.
  // Previously this called getDenyRuleForAgent per agent, which re-parsed
  // every deny rule for every agent (O(agents×rules) parse calls).
  const deniedAgentTypes = new Set<string>()
  for (const rule of getDenyRules(context)) {
    if (
      rule.ruleValue.toolName === agentToolName &&
      rule.ruleValue.ruleContent !== undefined
    ) {
      deniedAgentTypes.add(rule.ruleValue.ruleContent)
    }
  }
  return agents.filter(agent => !deniedAgentTypes.has(agent.agentType))
}

/**
 * Map of rule contents to the associated rule for a given tool.
 * e.g. the string key is "prefix:*" from "Bash(prefix:*)" for BashTool
 */
export function getRuleByContentsForTool(
  context: ToolPermissionContext,
  tool: Tool,
  behavior: PermissionBehavior,
): Map<string, PermissionRule> {
  return getRuleByContentsForToolName(
    context,
    getToolNameForPermissionCheck(tool),
    behavior,
  )
}

// Used to break circular dependency where a Tool calls this function
export function getRuleByContentsForToolName(
  context: ToolPermissionContext,
  toolName: string,
  behavior: PermissionBehavior,
): Map<string, PermissionRule> {
  const ruleByContents = new Map<string, PermissionRule>()
  let rules: PermissionRule[] = []
  switch (behavior) {
    case 'allow':
      rules = getAllowRules(context)
      break
    case 'deny':
      rules = getDenyRules(context)
      break
    case 'ask':
      rules = getAskRules(context)
      break
  }
  for (const rule of rules) {
    if (
      rule.ruleValue.toolName === toolName &&
      rule.ruleValue.ruleContent !== undefined &&
      rule.ruleBehavior === behavior
    ) {
      ruleByContents.set(rule.ruleValue.ruleContent, rule)
    }
  }
  return ruleByContents
}

/**
 * Runs PermissionRequest hooks for headless/async agents that cannot show
 * permission prompts. This gives hooks an opportunity to allow or deny
 * tool use before the fallback auto-deny kicks in.
 *
 * Returns a PermissionDecision if a hook made a decision, or null if no
 * hook provided a decision (caller should proceed to auto-deny).
 */
export async function runPermissionRequestHooksForHeadlessAgent(
  tool: Tool,
  input: { [key: string]: unknown },
  toolUseID: string,
  context: ToolUseContext,
  permissionMode: string | undefined,
  suggestions: PermissionUpdate[] | undefined,
): Promise<PermissionDecision | null> {
  const planModeWasActive =
    context.getAppState().toolPermissionContext.mode === 'plan'
  const result = await resolvePermissionRequestHooksForHeadlessAgent(
    tool,
    input,
    toolUseID,
    context,
    permissionMode,
    suggestions,
  )
  if (!result || !('pendingUpdates' in result)) return result

  return finishHeadlessHookAllow(tool, input, context, planModeWasActive, result)
}

type PendingHeadlessHookAllow = {
  decision: PermissionAllowDecision & { updatedInput: Record<string, unknown> }
  pendingUpdates: PermissionUpdate[]
}

async function finishHeadlessHookAllow(
  tool: Tool,
  input: Record<string, unknown>,
  context: ToolUseContext,
  planModeWasActive: boolean,
  result: PendingHeadlessHookAllow,
): Promise<PermissionDecision> {
  const revalidation = await revalidatePermissionRequestAllow(
    tool,
    input,
    result.decision.updatedInput,
    context,
    planModeWasActive,
    result.pendingUpdates,
  )
  return revalidation ?? result.decision
}

async function resolvePermissionRequestHooksForHeadlessAgent(
  tool: Tool,
  input: Record<string, unknown>,
  toolUseID: string,
  context: ToolUseContext,
  permissionMode: string | undefined,
  suggestions: PermissionUpdate[] | undefined,
): Promise<PermissionDecision | PendingHeadlessHookAllow | null> {
  const enforcePlanMode =
    context.getAppState().toolPermissionContext.mode === 'plan'
  const candidateRuleDecision = enforcePlanMode
    ? await checkRuleBasedPermissions(tool, input, context)
    : null
  if (candidateRuleDecision?.behavior === 'deny') {
    return candidateRuleDecision
  }
  try {
    for await (const hookResult of executePermissionRequestHooks(
      tool.name,
      toolUseID,
      input,
      context,
      permissionMode,
      suggestions,
      context.abortController.signal,
    )) {
      if (!hookResult.permissionRequestResult) {
        continue
      }
      const decision = hookResult.permissionRequestResult
      if (decision.behavior === 'allow') {
        const finalInput = decision.updatedInput ?? input
        // A hook approval may rewrite the input, but cannot grant itself a
        // working directory for the write it is approving.
        const writeBoundary = checkWriteBoundaryForAskRule(
          tool,
          finalInput,
          context.getAppState().toolPermissionContext,
        )
        if (writeBoundary) {
          return writeBoundary
        }
        const finalPlanMode =
          enforcePlanMode ||
          context.getAppState().toolPermissionContext.mode === 'plan'
        const finalRuleDecision = finalPlanMode
          ? await checkRuleBasedPermissions(tool, finalInput, context)
          : null
        if (finalRuleDecision?.behavior === 'deny') {
          return finalRuleDecision
        }
        const planModeDecision = await checkPlanModePermissions(
          tool,
          finalInput,
          context,
          enforcePlanMode,
        )
        if (planModeDecision) {
          return planModeDecision
        }
        if (
          finalRuleDecision?.behavior === 'ask' &&
          !samePermissionAskConstraint(
            candidateRuleDecision,
            finalRuleDecision,
          )
        ) {
          return suppressPromptIfConfigured(tool, finalRuleDecision)
        }
        const permissionUpdates = filterPermissionRequestHookUpdates(
          decision.updatedPermissions ?? [],
          enforcePlanMode ||
            context.getAppState().toolPermissionContext.mode === 'plan',
        )
        const allow: PendingHeadlessHookAllow['decision'] = {
          behavior: 'allow',
          updatedInput: finalInput,
          decisionReason: {
            type: 'hook',
            hookName: 'PermissionRequest',
          },
        }
        // The outer permission check owns the final, awaited validation.
        // Keep this approval's updates staged until that check completes.
        if (hasWriteBoundary(tool)) {
          return { decision: allow, pendingUpdates: permissionUpdates }
        }
        commitPermissionRequestUpdates(context, permissionUpdates)
        return allow
      }
      if (decision.behavior === 'deny') {
        if (decision.interrupt) {
          logForDebugging(
            `Hook interrupt: tool=${tool.name} hookMessage=${decision.message}`,
          )
          requestAbort(context.abortController, 'interrupt', {
            source: 'permission_hook',
            subsystem: 'tool_permission',
            controllerRole: 'query-root',
          })
        }
        return {
          behavior: 'deny',
          message: decision.message || 'Permission denied by hook',
          decisionReason: {
            type: 'hook',
            hookName: 'PermissionRequest',
            reason: decision.message,
          },
        }
      }
    }
  } catch (error) {
    // If hooks fail, fall through to auto-deny rather than crashing
    logError(
      new Error('PermissionRequest hook failed for headless agent', {
        cause: toError(error),
      }),
    )
  }
  return null
}

// The classifier never receives input.code raw: toCompactBlock in
// yoloClassifier.ts serializes the tool_use block first. JSONL mode
// JSON-escapes the script inside a {"REPL":"..."} line, so escape-heavy
// content inflates well beyond the raw length; legacy mode adds the
// `REPL ` prefix and trailing newline. Measure the serialized form so the
// guard trips exactly when the classifier input budget is exceeded. Because
// escaping only inflates, any script passing this guard is also short enough
// that truncateClassifierValue never truncates it before classification.
export function replClassifierAppliesForMode(
  mode: PermissionMode,
  autoModeActive: boolean,
): boolean {
  return mode === 'auto' || (mode === 'plan' && autoModeActive)
}

function measureReplClassifierRepresentation(code: string): number {
  if (isJsonlTranscriptEnabled()) {
    return jsonStringify({ [REPL_TOOL_NAME]: code }).length + 1
  }
  return `${REPL_TOOL_NAME} ${code}\n`.length
}

async function hasPermissionsToUseToolWithModeHandling(
  tool: Tool,
  input: Record<string, unknown>,
  context: ToolUseContext,
  assistantMessage: AssistantMessage,
  toolUseID: string,
): Promise<PermissionDecision | PendingHeadlessHookAllow> {
  const result = await hasPermissionsToUseToolInner(tool, input, context)

  // Reset consecutive denials on any allowed tool use in auto mode.
  // This ensures that a successful tool use (even one auto-allowed by rules)
  // breaks the consecutive denial streak.
  if (result.behavior === 'allow') {
    const appState = context.getAppState()
    if (feature('TRANSCRIPT_CLASSIFIER')) {
      const currentDenialState =
        context.localDenialTracking ?? appState.denialTracking
      if (
        appState.toolPermissionContext.mode === 'auto' &&
        currentDenialState &&
        currentDenialState.consecutiveDenials > 0
      ) {
        const newDenialState = recordSuccess(currentDenialState)
        persistDenialState(context, newDenialState)
      }
    }
    return result
  }

  // Apply dontAsk mode transformation: convert 'ask' to 'deny'
  // This is done at the end so it can't be bypassed by early returns
  if (result.behavior === 'ask') {
    const appState = context.getAppState()

    if (appState.toolPermissionContext.mode === 'dontAsk') {
      return {
        behavior: 'deny',
        decisionReason: {
          type: 'mode',
          mode: 'dontAsk',
        },
        message: DONT_ASK_REJECT_MESSAGE(tool.name),
      }
    }
    const replClassifierApplies = replClassifierAppliesForMode(
      appState.toolPermissionContext.mode,
      autoModeStateModule?.isAutoModeActive() ?? false,
    )
    const oversizedReplScript =
      replClassifierApplies &&
      tool.name === REPL_TOOL_NAME &&
      typeof input.code === 'string' &&
      measureReplClassifierRepresentation(input.code) > MAX_CLASSIFIER_BLOCK_VALUE_CHARS
    let promptResult = result
    if (oversizedReplScript) {
      logForDebugging(
        `Skipping auto mode classifier for ${tool.name}: REPL script exceeds the classifier input budget`,
      )
      promptResult = {
        ...result,
        message: `REPL scripts whose serialized classifier form exceeds ${MAX_CLASSIFIER_BLOCK_VALUE_CHARS.toLocaleString('en-US')} characters require manual approval because auto mode cannot classify the complete script.`,
      }
    }

    // Apply auto mode: use AI classifier instead of prompting user
    // Check this BEFORE shouldAvoidPermissionPrompts so classifiers work in headless mode
    if (
      feature('TRANSCRIPT_CLASSIFIER') &&
      replClassifierApplies &&
      !oversizedReplScript &&
      // The endpoint can change without a model change or a new gate check.
      getAutoModeEndpointTrust() !== false
    ) {
      // Non-classifier-approvable safetyCheck decisions stay immune to ALL
      // auto-approve paths: the acceptEdits fast-path, the safe-tool allowlist,
      // and the classifier. Step 1g only guards bypassPermissions; this guards
      // auto. classifierApprovable safetyChecks (sensitive-file paths) fall
      // through to the classifier — the fast-paths below naturally don't fire
      // because the tool's own checkPermissions still returns 'ask'.
      if (
        result.decisionReason?.type === 'safetyCheck' &&
        !result.decisionReason.classifierApprovable
      ) {
        if (appState.toolPermissionContext.shouldAvoidPermissionPrompts) {
          return {
            behavior: 'deny',
            message: result.message,
            decisionReason: {
              type: 'asyncAgent',
              reason:
                'Safety check requires interactive approval and permission prompts are not available in this context',
            },
          }
        }
        return suppressPromptIfConfigured(tool, result)
      }
      if (tool.requiresUserInteraction?.() && result.behavior === 'ask') {
        return suppressPromptIfConfigured(tool, result)
      }

      // Use local denial tracking for async subagents (whose setAppState
      // is a no-op), otherwise read from appState as before.
      const denialState =
        context.localDenialTracking ??
        appState.denialTracking ??
        createDenialTrackingState()

      // PowerShell requires explicit user permission in auto mode unless
      // POWERSHELL_AUTO_MODE (internal-only build flag) is on. When disabled, this
      // guard keeps PS out of the classifier and skips the acceptEdits
      // fast-path below. When enabled, PS flows through to the classifier like
      // Bash — the classifier prompt gets POWERSHELL_DENY_GUIDANCE appended so
      // it recognizes `iex (iwr ...)` as download-and-execute, etc.
      // Note: this runs inside the behavior === 'ask' branch, so allow rules
      // that fire earlier (step 2b toolAlwaysAllowedRule, PS prefix allow)
      // return before reaching here. Allow-rule protection is handled by
      // permissionSetup.ts: isOverlyBroadPowerShellAllowRule strips PowerShell(*)
      // and isDangerousPowerShellPermission strips iex/pwsh/Start-Process
      // prefix rules for ant users and auto mode entry.
      if (
        tool.name === POWERSHELL_TOOL_NAME &&
        !feature('POWERSHELL_AUTO_MODE')
      ) {
        if (appState.toolPermissionContext.shouldAvoidPermissionPrompts) {
          return {
            behavior: 'deny',
            message: 'PowerShell tool requires interactive approval',
            decisionReason: {
              type: 'asyncAgent',
              reason:
                'PowerShell tool requires interactive approval and permission prompts are not available in this context',
            },
          }
        }
        logForDebugging(
          `Skipping auto mode classifier for ${tool.name}: tool requires explicit user permission`,
        )
        return suppressPromptIfConfigured(tool, result)
      }

      // Before running the auto mode classifier, check if acceptEdits mode would
      // allow this action. This avoids expensive classifier API calls for safe
      // operations like file edits in the working directory.
      // Skip for Agent and REPL — their checkPermissions returns 'allow' for
      // acceptEdits mode, which would silently bypass the classifier. REPL
      // code can contain VM escapes between inner tool calls; the classifier
      // must see the glue JavaScript, not just the inner tool calls.
      if (
        result.behavior === 'ask' &&
        tool.name !== AGENT_TOOL_NAME &&
        tool.name !== REPL_TOOL_NAME
      ) {
        try {
          const parsedInput = tool.inputSchema.parse(input)
          const acceptEditsResult = await tool.checkPermissions(parsedInput, {
            ...context,
            getAppState: () => {
              const state = context.getAppState()
              return {
                ...state,
                toolPermissionContext: {
                  ...state.toolPermissionContext,
                  mode: 'acceptEdits' as const,
                },
              }
            },
          })
          if (acceptEditsResult.behavior === 'allow') {
            const newDenialState = recordSuccess(denialState)
            persistDenialState(context, newDenialState)
            logForDebugging(
              `Skipping auto mode classifier for ${tool.name}: would be allowed in acceptEdits mode`,
            )
            logEvent('tengu_auto_mode_decision', {
              decision:
                'allowed' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
              toolName: sanitizeToolNameForAnalytics(tool.name),
              inProtectedNamespace: isInProtectedNamespace(),
              // msg_id of the agent completion that produced this tool_use —
              // the action at the bottom of the classifier transcript. Joins
              // the decision back to the main agent's API response.
              agentMsgId: assistantMessage.message
                .id as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
              confidence:
                'high' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
              fastPath:
                'acceptEdits' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
            })
            return {
              behavior: 'allow',
              updatedInput: acceptEditsResult.updatedInput ?? input,
              decisionReason: {
                type: 'mode',
                mode: 'auto',
              },
            }
          }
        } catch (e) {
          if (e instanceof AbortError || e instanceof APIUserAbortError) {
            throw e
          }
          // If the acceptEdits check fails, fall through to the classifier
        }
      }

      // Allowlisted tools are safe and don't need YOLO classification.
      // This uses the safe-tool allowlist to skip unnecessary classifier API calls.
      if (classifierDecisionModule!.isAutoModeAllowlistedTool(tool.name)) {
        const newDenialState = recordSuccess(denialState)
        persistDenialState(context, newDenialState)
        logForDebugging(
          `Skipping auto mode classifier for ${tool.name}: tool is on the safe allowlist`,
        )
        logEvent('tengu_auto_mode_decision', {
          decision:
            'allowed' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
          toolName: sanitizeToolNameForAnalytics(tool.name),
          inProtectedNamespace: isInProtectedNamespace(),
          agentMsgId: assistantMessage.message
            .id as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
          confidence:
            'high' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
          fastPath:
            'allowlist' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
        })
        return {
          behavior: 'allow',
          updatedInput: input,
          decisionReason: {
            type: 'mode',
            mode: 'auto',
          },
        }
      }

      // Run the auto mode classifier
      const action = formatActionForClassifier(tool.name, input)
      setClassifierChecking(toolUseID)
      let classifierResult
      try {
        classifierResult = await classifyYoloAction(
          context.messages,
          action,
          context.options.tools,
          appState.toolPermissionContext,
          context.abortController.signal,
        )
      } finally {
        clearClassifierChecking(toolUseID)
      }

      // Notify ants when classifier error dumped prompts (will be in /share)
      if (
        process.env.USER_TYPE === 'ant' &&
        classifierResult.errorDumpPath &&
        context.addNotification
      ) {
        context.addNotification({
          key: 'auto-mode-error-dump',
          text: `Auto mode classifier error — prompts dumped to ${classifierResult.errorDumpPath} (included in /share)`,
          priority: 'immediate',
          color: 'error',
        })
      }

      // Log classifier decision for metrics (including overhead telemetry)
      const yoloDecision = classifierResult.unavailable
        ? 'unavailable'
        : classifierResult.shouldBlock
          ? 'blocked'
          : 'allowed'

      // Price each classifier request on its own. The combined usage total
      // is only for telemetry; summing the tokens first would treat two
      // short Haiku 5.5 prompts as one long prompt.
      const stage1CostUSD =
        classifierResult.stage1Usage && classifierResult.model
          ? calculateCostFromTokens(
              classifierResult.model,
              classifierResult.stage1Usage,
            )
          : undefined
      const stage2CostUSD =
        classifierResult.stage2Usage && classifierResult.model
          ? calculateCostFromTokens(
              classifierResult.model,
              classifierResult.stage2Usage,
            )
          : undefined
      const classifierCostUSD =
        stage1CostUSD !== undefined || stage2CostUSD !== undefined
          ? (stage1CostUSD ?? 0) + (stage2CostUSD ?? 0)
          : classifierResult.usage && classifierResult.model
            ? calculateCostFromTokens(
                classifierResult.model,
                classifierResult.usage,
              )
            : undefined
      logEvent('tengu_auto_mode_decision', {
        decision:
          yoloDecision as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
        toolName: sanitizeToolNameForAnalytics(tool.name),
        inProtectedNamespace: isInProtectedNamespace(),
        // msg_id of the agent completion that produced this tool_use —
        // the action at the bottom of the classifier transcript.
        agentMsgId: assistantMessage.message
          .id as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
        classifierModel:
          classifierResult.model as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
        consecutiveDenials: classifierResult.shouldBlock
          ? denialState.consecutiveDenials + 1
          : 0,
        totalDenials: classifierResult.shouldBlock
          ? denialState.totalDenials + 1
          : denialState.totalDenials,
        // Overhead telemetry: token usage and latency for the classifier API call
        classifierInputTokens: classifierResult.usage?.inputTokens,
        classifierOutputTokens: classifierResult.usage?.outputTokens,
        classifierCacheReadInputTokens:
          classifierResult.usage?.cacheReadInputTokens,
        classifierCacheCreationInputTokens:
          classifierResult.usage?.cacheCreationInputTokens,
        classifierDurationMs: classifierResult.durationMs,
        // Character lengths of the prompt components sent to the classifier
        classifierSystemPromptLength:
          classifierResult.promptLengths?.systemPrompt,
        classifierToolCallsLength: classifierResult.promptLengths?.toolCalls,
        classifierUserPromptsLength:
          classifierResult.promptLengths?.userPrompts,
        // Session totals at time of classifier call (for computing overhead %).
        // These are main-transcript-only — sideQuery (used by the classifier)
        // does NOT call addToTotalSessionCost, so classifier tokens are excluded.
        sessionInputTokens: getTotalInputTokens(),
        sessionOutputTokens: getTotalOutputTokens(),
        sessionCacheReadInputTokens: getTotalCacheReadInputTokens(),
        sessionCacheCreationInputTokens: getTotalCacheCreationInputTokens(),
        classifierCostUSD,
        classifierStage:
          classifierResult.stage as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
        classifierStage1InputTokens: classifierResult.stage1Usage?.inputTokens,
        classifierStage1OutputTokens:
          classifierResult.stage1Usage?.outputTokens,
        classifierStage1CacheReadInputTokens:
          classifierResult.stage1Usage?.cacheReadInputTokens,
        classifierStage1CacheCreationInputTokens:
          classifierResult.stage1Usage?.cacheCreationInputTokens,
        classifierStage1DurationMs: classifierResult.stage1DurationMs,
        classifierStage1RequestId:
          classifierResult.stage1RequestId as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
        classifierStage1MsgId:
          classifierResult.stage1MsgId as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
        classifierStage1CostUSD: stage1CostUSD,
        classifierStage2InputTokens: classifierResult.stage2Usage?.inputTokens,
        classifierStage2OutputTokens:
          classifierResult.stage2Usage?.outputTokens,
        classifierStage2CacheReadInputTokens:
          classifierResult.stage2Usage?.cacheReadInputTokens,
        classifierStage2CacheCreationInputTokens:
          classifierResult.stage2Usage?.cacheCreationInputTokens,
        classifierStage2DurationMs: classifierResult.stage2DurationMs,
        classifierStage2RequestId:
          classifierResult.stage2RequestId as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
        classifierStage2MsgId:
          classifierResult.stage2MsgId as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
        classifierStage2CostUSD: stage2CostUSD,
      })

      if (classifierResult.durationMs !== undefined) {
        addToTurnClassifierDuration(classifierResult.durationMs)
      }

      if (classifierResult.shouldBlock) {
        // Transcript exceeded the classifier's context window — deterministic
        // error, won't recover on retry. Skip iron_gate and fall back to
        // normal prompting so the user can approve/deny manually.
        if (classifierResult.transcriptTooLong) {
          if (appState.toolPermissionContext.shouldAvoidPermissionPrompts) {
            // Permanent condition (transcript only grows) — deny-retry-deny
            // wastes tokens without ever hitting the denial-limit abort.
            throw new AbortError(
              'Agent aborted: auto mode classifier transcript exceeded context window in headless mode',
            )
          }
          logForDebugging(
            'Auto mode classifier transcript too long, falling back to normal permission handling',
            { level: 'warn' },
          )
          return suppressPromptIfConfigured(tool, {
            ...result,
            decisionReason: {
              type: 'other',
              reason:
                'Auto mode classifier transcript exceeded context window, falling back to manual approval',
            },
          })
        }
        // When classifier is unavailable (API error), behavior depends on
        // the tengu_iron_gate_closed gate.
        if (classifierResult.unavailable) {
          if (
            // The local growthbook shim takes no refresh-interval argument.
            getFeatureValue_CACHED_WITH_REFRESH('tengu_iron_gate_closed', true)
          ) {
            logForDebugging(
              'Auto mode classifier unavailable, denying with retry guidance (fail closed)',
              { level: 'warn' },
            )
            return {
              behavior: 'deny',
              decisionReason: {
                type: 'classifier',
                classifier: 'auto-mode',
                reason: 'Classifier unavailable',
              },
              message: buildClassifierUnavailableMessage(
                tool.name,
                classifierResult.model,
              ),
            }
          }
          // Fail open: fall back to normal permission handling
          logForDebugging(
            'Auto mode classifier unavailable, falling back to normal permission handling (fail open)',
            { level: 'warn' },
          )
          return suppressPromptIfConfigured(tool, result)
        }

        // Update denial tracking and check limits
        const newDenialState = recordDenial(denialState)
        persistDenialState(context, newDenialState)

        logForDebugging(
          `Auto mode classifier blocked action: ${classifierResult.reason}`,
          { level: 'warn' },
        )

        // If denial limit hit, fall back to prompting so the user
        // can review. We check after the classifier so we can include
        // its reason in the prompt.
        const denialLimitResult = handleDenialLimitExceeded(
          newDenialState,
          appState,
          classifierResult.reason,
          assistantMessage,
          tool,
          result,
          context,
        )
        if (denialLimitResult) {
          return suppressPromptIfConfigured(tool, denialLimitResult)
        }

        return {
          behavior: 'deny',
          decisionReason: {
            type: 'classifier',
            classifier: 'auto-mode',
            reason: classifierResult.reason,
          },
          message: buildYoloRejectionMessage(classifierResult.reason),
        }
      }

      // Reset consecutive denials on success
      const newDenialState = recordSuccess(denialState)
      persistDenialState(context, newDenialState)

      return {
        behavior: 'allow',
        updatedInput: input,
        decisionReason: {
          type: 'classifier',
          classifier: 'auto-mode',
          reason: classifierResult.reason,
        },
      }
    }

    // When permission prompts should be avoided (e.g., background/headless agents),
    // run PermissionRequest hooks first to give them a chance to allow/deny.
    // Only auto-deny if no hook provides a decision.
    if (appState.toolPermissionContext.shouldAvoidPermissionPrompts) {
      const hookDecision = await resolvePermissionRequestHooksForHeadlessAgent(
        tool,
        input,
        toolUseID,
        context,
        appState.toolPermissionContext.mode,
        promptResult.suggestions,
      )
      if (hookDecision) {
        return hookDecision
      }
      return {
        behavior: 'deny',
        decisionReason: {
          type: 'asyncAgent',
          reason: 'Permission prompts are not available in this context',
        },
        message: oversizedReplScript ? promptResult.message : AUTO_REJECT_MESSAGE(tool.name),
      }
    }

    // permissions.denyInsteadOfPrompting: any decision that survived to this
    // point would wait on a user prompt, so deny it instead. Runs last in the
    // ask block so dontAsk mode, auto-mode classification, and headless deny
    // keep their existing precedence.
    return suppressPromptIfConfigured(tool, promptResult)
  }

  return result
}

export const hasPermissionsToUseTool: CanUseToolFn = async (
  tool,
  input,
  context,
  assistantMessage,
  toolUseID,
): Promise<PermissionDecision> => {
  const planModeWasActive =
    context.getAppState().toolPermissionContext.mode === 'plan'
  const result = await hasPermissionsToUseToolWithModeHandling(
    tool,
    input,
    context,
    assistantMessage,
    toolUseID,
  )
  if ('pendingUpdates' in result) {
    return finishHeadlessHookAllow(tool, input, context, planModeWasActive, result)
  }
  if (result.behavior !== 'allow') {
    return result
  }

  const finalInput = result.updatedInput ?? input
  const planModeDecision =
    await revalidatePlanModePermissionAllowWithRaceGuard(
      tool,
      input,
      finalInput,
      context,
      planModeWasActive,
    )
  if (planModeDecision) {
    return planModeDecision
  }
  // The awaited revalidation can span a concurrent removal of the directory
  // covering finalInput; the allow must hold against the live boundary.
  return (
    checkWriteBoundaryForAskRule(
      tool,
      finalInput,
      context.getAppState().toolPermissionContext,
    ) ?? result
  )
}

/**
 * Persist denial tracking state. For async subagents with localDenialTracking,
 * mutate the local state in place (since setAppState is a no-op). Otherwise,
 * write to appState as usual.
 */
function persistDenialState(
  context: ToolUseContext,
  newState: DenialTrackingState,
): void {
  if (context.localDenialTracking) {
    Object.assign(context.localDenialTracking, newState)
  } else {
    context.setAppState(prev => {
      // recordSuccess returns the same reference when state is
      // unchanged. Returning prev here lets store.setState's Object.is check
      // skip the listener loop entirely.
      if (prev.denialTracking === newState) return prev
      return { ...prev, denialTracking: newState }
    })
  }
}

/**
 * Check if a denial limit was exceeded and return an 'ask' result
 * so the user can review. Returns null if no limit was hit.
 */
function handleDenialLimitExceeded(
  denialState: DenialTrackingState,
  appState: {
    toolPermissionContext: { shouldAvoidPermissionPrompts?: boolean }
  },
  classifierReason: string,
  assistantMessage: AssistantMessage,
  tool: Tool,
  result: PermissionDecision,
  context: ToolUseContext,
): PermissionDecision | null {
  if (!shouldFallbackToPrompting(denialState)) {
    return null
  }

  const hitTotalLimit = denialState.totalDenials >= DENIAL_LIMITS.maxTotal
  const isHeadless = appState.toolPermissionContext.shouldAvoidPermissionPrompts
  // Capture counts before persistDenialState, which may mutate denialState
  // in-place via Object.assign for subagents with localDenialTracking.
  const totalCount = denialState.totalDenials
  const consecutiveCount = denialState.consecutiveDenials
  const warning = hitTotalLimit
    ? `${totalCount} actions were blocked this session. Please review the transcript before continuing.`
    : `${consecutiveCount} consecutive actions were blocked. Please review the transcript before continuing.`

  logEvent('tengu_auto_mode_denial_limit_exceeded', {
    limit: (hitTotalLimit
      ? 'total'
      : 'consecutive') as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
    mode: (isHeadless
      ? 'headless'
      : 'cli') as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
    messageID: assistantMessage.message
      .id as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
    consecutiveDenials: consecutiveCount,
    totalDenials: totalCount,
    toolName: sanitizeToolNameForAnalytics(tool.name),
  })

  if (isHeadless) {
    throw new AbortError(
      'Agent aborted: too many classifier denials in headless mode',
    )
  }

  logForDebugging(
    `Classifier denial limit exceeded, falling back to prompting: ${warning}`,
    { level: 'warn' },
  )

  if (hitTotalLimit) {
    persistDenialState(context, {
      ...denialState,
      totalDenials: 0,
      consecutiveDenials: 0,
    })
  }

  // Preserve the original classifier value (e.g. 'dangerous-agent-action')
  // so downstream analytics in interactiveHandler can log the correct
  // user override event.
  const originalClassifier =
    result.decisionReason?.type === 'classifier'
      ? result.decisionReason.classifier
      : 'auto-mode'

  return {
    ...result,
    decisionReason: {
      type: 'classifier',
      classifier: originalClassifier,
      reason: `${warning}\n\nLatest blocked action: ${classifierReason}`,
    },
  }
}

/**
 * Check only the rule-based steps of the permission pipeline — the subset
 * that bypassPermissions mode respects (everything that fires before step 2a).
 *
 * Returns a deny/ask decision if a rule blocks the tool, or null if no rule
 * objects. Unlike hasPermissionsToUseTool, this does NOT run the auto mode classifier,
 * mode-based transformations (dontAsk/auto/asyncAgent), PermissionRequest hooks,
 * or bypassPermissions / always-allowed checks.
 *
 * Caller must pre-check tool.requiresUserInteraction() — step 1e is not replicated.
 */
export async function checkRuleBasedPermissions(
  tool: Tool,
  input: { [key: string]: unknown },
  context: ToolUseContext,
): Promise<PermissionAskDecision | PermissionDenyDecision | null> {
  const appState = context.getAppState()
  const isFullAccessMode = appState.toolPermissionContext.mode === 'fullAccess'

  // 1a. Entire tool is denied by rule
  const denyRule = getDenyRuleForTool(appState.toolPermissionContext, tool)
  if (denyRule) {
    return {
      behavior: 'deny',
      decisionReason: {
        type: 'rule',
        rule: denyRule,
      },
      message: `Permission to use ${tool.name} has been denied.`,
    }
  }

  // 1b. Entire tool has an ask rule
  const askRule = getAskRuleForTool(appState.toolPermissionContext, tool)
  if (askRule) {
    const canSandboxAutoAllow =
      tool.name === BASH_TOOL_NAME &&
      SandboxManager.isSandboxingEnabled() &&
      SandboxManager.isAutoAllowBashIfSandboxedEnabled() &&
      shouldUseSandbox(input)

    if (!canSandboxAutoAllow && !isFullAccessMode) {
      const writeBoundary = checkWriteBoundaryForAskRule(
        tool,
        input,
        appState.toolPermissionContext,
      )
      if (writeBoundary) {
        return writeBoundary
      }
      // Return the raw ask so intermediate callers can still run
      // PermissionRequest hooks before deciding. Prompt suppression is
      // applied where a rule-derived ask escapes as the final decision.
      return {
        behavior: 'ask',
        decisionReason: {
          type: 'rule',
          rule: askRule,
        },
        message: createPermissionRequestMessage(tool.name),
      }
    }
    // Fall through to let tool.checkPermissions handle command-specific rules
  }

  // 1c. Tool-specific permission check (e.g. bash subcommand rules)
  let toolPermissionResult: PermissionResult = {
    behavior: 'passthrough',
    message: createPermissionRequestMessage(tool.name),
  }
  try {
    const parsedInput = tool.inputSchema.parse(input)
    toolPermissionResult = await tool.checkPermissions(parsedInput, context)
  } catch (e) {
    if (e instanceof AbortError || e instanceof APIUserAbortError) {
      throw e
    }
    logError(e)
  }

  // 1d. Tool implementation denied (catches bash subcommand denies wrapped
  // in subcommandResults — no need to inspect decisionReason.type)
  if (toolPermissionResult?.behavior === 'deny') {
    return toolPermissionResult
  }

  if (isFullAccessMode) {
    return null
  }

  // 1f. Content-specific ask rules from tool.checkPermissions
  // (e.g. Bash(npm publish:*) → {ask, type:'rule', ruleBehavior:'ask'})
  if (
    toolPermissionResult?.behavior === 'ask' &&
    toolPermissionResult.decisionReason?.type === 'rule' &&
    toolPermissionResult.decisionReason.rule.ruleBehavior === 'ask'
  ) {
    return toolPermissionResult
  }

  // 1g. Safety checks (e.g. .git/, .claude/, .vscode/, shell configs) are
  // bypass-immune — they must prompt even when a PreToolUse hook returned
  // allow. Full Access is the explicit second-level opt-in that skips them.
  // checkPathSafetyForAutoEdit returns {type:'safetyCheck'} for these.
  if (
    toolPermissionResult?.behavior === 'ask' &&
    toolPermissionResult.decisionReason?.type === 'safetyCheck' &&
    // Widen: control flow already narrowed 'fullAccess' away via the
    // isFullAccessMode early return; keep the defensive re-check as-is.
    (appState.toolPermissionContext.mode as PermissionMode) !== 'fullAccess'
  ) {
    return toolPermissionResult
  }

  // No rule-based objection
  return null
}

export function samePermissionAskConstraint(
  candidate: Awaited<ReturnType<typeof checkRuleBasedPermissions>>,
  final: PermissionAskDecision,
): boolean {
  if (candidate?.behavior !== 'ask') {
    return false
  }

  const candidateReason = candidate.decisionReason
  const finalReason = final.decisionReason
  if (candidateReason?.type === 'rule' && finalReason?.type === 'rule') {
    return (
      candidateReason.rule.source === finalReason.rule.source &&
      candidateReason.rule.ruleBehavior === finalReason.rule.ruleBehavior &&
      candidateReason.rule.ruleValue.toolName ===
        finalReason.rule.ruleValue.toolName &&
      candidateReason.rule.ruleValue.ruleContent ===
        finalReason.rule.ruleValue.ruleContent
    )
  }

  return (
    candidateReason?.type === finalReason?.type &&
    candidate.message === final.message &&
    candidate.blockedPath === final.blockedPath
  )
}

/**
 * Revalidates an externally approved input when plan mode is active. The
 * original ask constraint may be satisfied by the approval, but a rewritten
 * input cannot introduce a different ask/deny constraint or cross the
 * mechanical plan-mode boundary.
 */
export async function revalidatePlanModePermissionAllow(
  tool: Tool,
  originalInput: { [key: string]: unknown },
  finalInput: { [key: string]: unknown },
  context: ToolUseContext,
  planModeWasActive = false,
): Promise<PermissionDecision | null> {
  // Some SDK embedders provide a minimal context when no local permission
  // mode is configured. There is no plan-mode state to enforce in that case.
  if (typeof context.getAppState !== 'function') {
    return null
  }
  if (
    !planModeWasActive &&
    context.getAppState().toolPermissionContext.mode !== 'plan' &&
    context.getRootAppState?.().toolPermissionContext.mode !== 'plan'
  ) {
    return null
  }

  const candidateRuleDecision = await checkRuleBasedPermissions(
    tool,
    originalInput,
    context,
  )
  if (candidateRuleDecision?.behavior === 'deny') {
    return candidateRuleDecision
  }

  const finalRuleDecision = await checkRuleBasedPermissions(
    tool,
    finalInput,
    context,
  )
  if (finalRuleDecision?.behavior === 'deny') {
    return finalRuleDecision
  }

  const planModeDecision = await checkPlanModePermissions(
    tool,
    finalInput,
    context,
    true,
  )
  if (planModeDecision) {
    return planModeDecision
  }

  if (
    finalRuleDecision?.behavior === 'ask' &&
    !samePermissionAskConstraint(candidateRuleDecision, finalRuleDecision)
  ) {
    return suppressPromptIfConfigured(tool, {
      ...finalRuleDecision,
      updatedInput: finalInput,
    })
  }

  return null
}

/**
 * Revalidates an approval and closes the async boundary where plan mode can
 * become active after the first check has already read the previous mode.
 */
export async function revalidatePlanModePermissionAllowWithRaceGuard(
  tool: Tool,
  originalInput: { [key: string]: unknown },
  finalInput: { [key: string]: unknown },
  context: ToolUseContext,
  planModeWasActive =
    typeof context.getAppState === 'function' &&
    (context.getAppState().toolPermissionContext.mode === 'plan' ||
      context.getRootAppState?.().toolPermissionContext.mode === 'plan'),
): Promise<PermissionDecision | null> {
  let revalidation = await revalidatePlanModePermissionAllow(
    tool,
    originalInput,
    finalInput,
    context,
    planModeWasActive,
  )
  const enforcePlanMode =
    planModeWasActive ||
    (typeof context.getAppState === 'function' &&
      (context.getAppState().toolPermissionContext.mode === 'plan' ||
        context.getRootAppState?.().toolPermissionContext.mode === 'plan'))
  if (!revalidation && enforcePlanMode && !planModeWasActive) {
    revalidation = await revalidatePlanModePermissionAllow(
      tool,
      originalInput,
      finalInput,
      context,
      true,
    )
  }
  return revalidation
}

function planModeDenial(toolName: string): PermissionDenyDecision {
  return {
    behavior: 'deny',
    decisionReason: { type: 'mode', mode: 'plan' },
    message: `Plan mode is read-only. Exit plan mode before using ${toolName}.`,
  }
}

// Resolve the agent definition the same way AgentTool.call does: exact
// identity first, then case-insensitive fallback, honoring deny rules and
// the allowedAgentTypes restriction. A case-insensitive-only lookup can
// select a built-in definition when a custom agent of the same name
// (differing only by case) is also registered, granting the built-in
// exemption to a request that AgentTool.call would route to the custom
// definition. Returns undefined when the resolved agent is excluded.
function resolveAgentDefinitionForPlanGate(
  activeAgents: Array<{ agentType: string; source?: string }>,
  allowedAgentTypes: string[] | undefined,
  permissionContext: ToolPermissionContext,
  agentType: string,
): { agentType: string; source?: string } | undefined {
  const targetLower = agentType.trim().toLowerCase()
  const denied = new Set<string>()
  for (const rule of getDenyRules(permissionContext)) {
    if (
      rule.ruleValue.toolName === AGENT_TOOL_NAME &&
      rule.ruleValue.ruleContent !== undefined
    ) {
      denied.add(rule.ruleValue.ruleContent.toLowerCase())
    }
  }
  const exactMatch = activeAgents.find(a => a.agentType === agentType.trim())
  const exactAllowed =
    !exactMatch ||
    (!denied.has(exactMatch.agentType.toLowerCase()) &&
      (!allowedAgentTypes || allowedAgentTypes.includes(exactMatch.agentType)))
  if (exactMatch && !exactAllowed) {
    return undefined
  }
  // The fallback pool must mirror AgentTool.call: filter by the
  // allowedAgentTypes restriction first, then by deny rules, so the
  // case-insensitive fallback cannot select an agent that the allow-list
  // or a deny rule would exclude.
  const allowListPool = allowedAgentTypes
    ? activeAgents.filter(a => allowedAgentTypes.includes(a.agentType))
    : activeAgents
  const fallbackPool = denied.size > 0
    ? allowListPool.filter(a => !denied.has(a.agentType.toLowerCase()))
    : allowListPool
  return (
    exactMatch ??
    fallbackPool.find(a => a.agentType.toLowerCase() === targetLower)
  )
}

/**
 * Mechanical plan-mode invariant. A null result means the invocation is
 * demonstrably read-only (or is the exact active-plan-file exception) and
 * should continue through the ordinary permission flow.
 */
export async function checkPlanModePermissions(
  tool: Tool,
  input: { [key: string]: unknown },
  context: ToolUseContext,
  planModeWasActive = false,
): Promise<PermissionDenyDecision | null> {
  if (
    !planModeWasActive &&
    context.getAppState().toolPermissionContext.mode !== 'plan'
  ) {
    return null
  }

  let parsed: ReturnType<Tool['inputSchema']['safeParse']>
  try {
    parsed = tool.inputSchema.safeParse(input)
  } catch (error) {
    logError(error)
    return planModeDenial(tool.name)
  }
  if (!parsed.success) {
    return planModeDenial(tool.name)
  }

  // MCP tools are classified only by their readOnlyHint-backed isReadOnly().
  // Their server-provided names must never enter trusted built-in exceptions.
  if (tool.isMcp || tool.mcpInfo !== undefined) {
    try {
      return tool.isReadOnly(parsed.data) ? null : planModeDenial(tool.name)
    } catch (error) {
      logError(error)
      return planModeDenial(tool.name)
    }
  }

  if (tool.name === EXIT_PLAN_MODE_V2_TOOL_NAME) {
    return null
  }

  if (tool.name === SEND_MESSAGE_TOOL_NAME) {
    return planModeDenial(tool.name)
  }

  if (tool.name === AGENT_TOOL_NAME) {
    const agentInput = parsed.data as Record<string, unknown>
    const rawAgentInput = input as Record<string, unknown>
    const agentType = agentInput.subagent_type
    // Resolve the agent the same way AgentTool.call does: exact identity
    // first, then case-insensitive fallback, honoring deny rules and the
    // allowedAgentTypes restriction. A case-insensitive-only lookup can
    // select a built-in definition when a custom agent of the same name
    // (differing only by case) is also registered, granting the built-in
    // exemption to a request that AgentTool.call would route to the custom
    // definition.
    const resolvedDefinition =
      typeof agentType === 'string'
        ? resolveAgentDefinitionForPlanGate(
            context.options.agentDefinitions?.activeAgents ?? [],
            context.options.agentDefinitions?.allowedAgentTypes,
            context.getAppState().toolPermissionContext,
            agentType,
          )
        : undefined
    const isSafeOneShot =
      typeof agentType === 'string' &&
      ONE_SHOT_BUILTIN_AGENT_TYPES.has(resolvedDefinition?.agentType ?? '') &&
      resolvedDefinition?.source === 'built-in'
    const hasUnsafeWrapperOptions =
      rawAgentInput.name !== undefined ||
      rawAgentInput.team_name !== undefined ||
      rawAgentInput.mode !== undefined ||
      rawAgentInput.isolation !== undefined ||
      rawAgentInput.cwd !== undefined ||
      rawAgentInput.run_in_background === true

    return isSafeOneShot && !hasUnsafeWrapperOptions
      ? null
      : planModeDenial(tool.name)
  }

  if (
    (tool.name === FILE_EDIT_TOOL_NAME || tool.name === FILE_WRITE_TOOL_NAME) &&
    typeof (parsed.data as Record<string, unknown>).file_path === 'string' &&
    isActivePlanFileForContext(
      (parsed.data as Record<string, string>).file_path,
      context.agentId,
    )
  ) {
    return null
  }

  // REPL is a transparent orchestration wrapper with no direct filesystem,
  // process, or network capability. Every inner effect passes back through
  // this same plan-mode guard under the inner tool identity, so the wrapper
  // itself is safe to use for read-only planning even though a particular
  // script may contain mutations that will be denied when reached.
  if (tool.name === REPL_TOOL_NAME) {
    return null
  }

  // Transparent wrappers execute operations other than the action described
  // by their own input. Their inner calls remain guarded separately, but the
  // wrapper itself is not proof of a read-only invocation.
  if (tool.isTransparentWrapper?.()) {
    return planModeDenial(tool.name)
  }

  let isReadOnly = false
  try {
    if (tool.name === POWERSHELL_TOOL_NAME) {
      const command = (parsed.data as Record<string, unknown>).command
      isReadOnly =
        typeof command === 'string' &&
        (await isPowerShellCommandReadOnly(command))
    } else {
      isReadOnly = tool.isReadOnly(parsed.data)
    }
  } catch (error) {
    logError(error)
  }

  return isReadOnly ? null : planModeDenial(tool.name)
}

async function hasPermissionsToUseToolInner(
  tool: Tool,
  input: { [key: string]: unknown },
  context: ToolUseContext,
): Promise<PermissionDecision> {
  if (context.abortController.signal.aborted) {
    throw new AbortError()
  }

  let appState = context.getAppState()
  const enforcePlanMode = appState.toolPermissionContext.mode === 'plan'
  let isFullAccessMode = appState.toolPermissionContext.mode === 'fullAccess'

  // 1. Check if the tool is denied
  // 1a. Entire tool is denied
  const denyRule = getDenyRuleForTool(appState.toolPermissionContext, tool)
  if (denyRule) {
    return {
      behavior: 'deny',
      decisionReason: {
        type: 'rule',
        rule: denyRule,
      },
      message: `Permission to use ${tool.name} has been denied.`,
    }
  }

  // 1b. Check if the entire tool should always ask for permission
  const askRule = getAskRuleForTool(appState.toolPermissionContext, tool)
  let canSandboxAutoAllowAskRule = false
  if (askRule) {
    // When autoAllowBashIfSandboxed is on, sandboxed commands skip the ask rule and
    // auto-allow via Bash's checkPermissions. Commands that won't be sandboxed (excluded
    // commands, dangerouslyDisableSandbox) still need to respect the ask rule.
    canSandboxAutoAllowAskRule =
      tool.name === BASH_TOOL_NAME &&
      SandboxManager.isSandboxingEnabled() &&
      SandboxManager.isAutoAllowBashIfSandboxedEnabled() &&
      shouldUseSandbox(input)

    if (
      !canSandboxAutoAllowAskRule &&
      !isFullAccessMode &&
      appState.toolPermissionContext.mode !== 'plan'
    ) {
      const writeBoundary = checkWriteBoundaryForAskRule(
        tool,
        input,
        appState.toolPermissionContext,
      )
      if (writeBoundary) {
        return writeBoundary
      }
      return {
        behavior: 'ask',
        decisionReason: {
          type: 'rule',
          rule: askRule,
        },
        message: createPermissionRequestMessage(tool.name),
      }
    }
    // Fall through to let Bash's checkPermissions handle command-specific rules
  }

  // 1c. Ask the tool implementation for a permission result
  // Overridden unless tool input schema is not valid
  let toolPermissionResult: PermissionResult = {
    behavior: 'passthrough',
    message: createPermissionRequestMessage(tool.name),
  }
  try {
    const parsedInput = tool.inputSchema.parse(input)
    toolPermissionResult = await tool.checkPermissions(parsedInput, context)
  } catch (e) {
    // Rethrow abort errors so they propagate properly
    if (e instanceof AbortError || e instanceof APIUserAbortError) {
      throw e
    }
    logError(e)
  }

  // 1d. Tool implementation denied permission
  if (toolPermissionResult?.behavior === 'deny') {
    return toolPermissionResult
  }

  const permissionInput = getUpdatedInputOrFallback(toolPermissionResult, input)
  const planModeDecision = await checkPlanModePermissions(
    tool,
    permissionInput,
    context,
    enforcePlanMode,
  )
  if (planModeDecision) {
    return planModeDecision
  }

  // In plan mode, defer an entire-tool ask rule until after the mechanical
  // policy has rejected mutations. Read-only invocations still preserve it.
  if (
    askRule &&
    !isFullAccessMode &&
    (context.getAppState().toolPermissionContext.mode === 'plan' ||
      !canSandboxAutoAllowAskRule)
  ) {
    return {
      behavior: 'ask',
      decisionReason: { type: 'rule', rule: askRule },
      message: createPermissionRequestMessage(tool.name),
    }
  }

  // 1e. Tool requires user interaction even in bypass mode
  if (
    tool.requiresUserInteraction?.() &&
    toolPermissionResult?.behavior === 'ask'
  ) {
    return toolPermissionResult
  }

  appState = context.getAppState()
  isFullAccessMode = appState.toolPermissionContext.mode === 'fullAccess'
  if (isFullAccessMode) {
    return {
      behavior: 'allow',
      updatedInput: getUpdatedInputOrFallback(toolPermissionResult, input),
      decisionReason: {
        type: 'mode',
        mode: 'fullAccess',
      },
    }
  }

  // 1f. Content-specific ask rules from tool.checkPermissions take precedence
  // over bypassPermissions mode. When a user explicitly configures a
  // content-specific ask rule (e.g. Bash(npm publish:*)), the tool's
  // checkPermissions returns {behavior:'ask', decisionReason:{type:'rule',
  // rule:{ruleBehavior:'ask'}}}. This must be respected even in bypass mode,
  // just as deny rules are respected at step 1d.
  if (
    toolPermissionResult?.behavior === 'ask' &&
    toolPermissionResult.decisionReason?.type === 'rule' &&
    toolPermissionResult.decisionReason.rule.ruleBehavior === 'ask'
  ) {
    return toolPermissionResult
  }

  // 1g. Safety checks (e.g. .git/, .claude/, .vscode/, shell configs) are
  // bypass-immune — they must prompt even in bypassPermissions mode. Full
  // Access is the explicit second-level opt-in that skips these prompts.
  // checkPathSafetyForAutoEdit returns {type:'safetyCheck'} for these paths.
  if (
    toolPermissionResult?.behavior === 'ask' &&
    toolPermissionResult.decisionReason?.type === 'safetyCheck' &&
    appState.toolPermissionContext.mode !== 'fullAccess'
  ) {
    return toolPermissionResult
  }

  // 2a. Check if mode allows the tool to run
  // IMPORTANT: Call getAppState() to get the latest value
  appState = context.getAppState()
  // Check if permissions should be bypassed:
  // - Direct bypassPermissions mode
  const shouldBypassPermissions =
    appState.toolPermissionContext.mode === 'bypassPermissions' ||
    appState.toolPermissionContext.mode === 'fullAccess'
  if (shouldBypassPermissions) {
    return {
      behavior: 'allow',
      updatedInput: getUpdatedInputOrFallback(toolPermissionResult, input),
      decisionReason: {
        type: 'mode',
        mode: appState.toolPermissionContext.mode,
      },
    }
  }

  // 2b. Entire tool is allowed
  const alwaysAllowedRule = toolAlwaysAllowedRule(
    appState.toolPermissionContext,
    tool,
  )
  if (alwaysAllowedRule) {
    return {
      behavior: 'allow',
      updatedInput: getUpdatedInputOrFallback(toolPermissionResult, input),
      decisionReason: {
        type: 'rule',
        rule: alwaysAllowedRule,
      },
    }
  }

  // 3. Convert "passthrough" to "ask"
  const result: PermissionDecision =
    toolPermissionResult.behavior === 'passthrough'
      ? {
          ...toolPermissionResult,
          behavior: 'ask' as const,
          message: createPermissionRequestMessage(
            tool.name,
            toolPermissionResult.decisionReason,
          ),
        }
      : toolPermissionResult

  if (result.behavior === 'ask' && result.suggestions) {
    logForDebugging(
      `Permission suggestions for ${tool.name}: ${jsonStringify(result.suggestions, null, 2)}`,
    )
  }

  return result
}

type EditPermissionRuleArgs = {
  initialContext: ToolPermissionContext
  setToolPermissionContext: (updatedContext: ToolPermissionContext) => void
}

/**
 * Delete a permission rule from the appropriate destination
 */
export async function deletePermissionRule({
  rule,
  initialContext,
  setToolPermissionContext,
}: EditPermissionRuleArgs & { rule: PermissionRule }): Promise<void> {
  if (
    rule.source === 'policySettings' ||
    rule.source === 'flagSettings' ||
    rule.source === 'command'
  ) {
    throw new Error('Cannot delete permission rules from read-only settings')
  }

  const updatedContext = applyPermissionUpdate(initialContext, {
    type: 'removeRules',
    rules: [rule.ruleValue],
    behavior: rule.ruleBehavior,
    destination: rule.source as PermissionUpdateDestination,
  })

  // Per-destination logic to delete the rule from settings
  const destination = rule.source
  switch (destination) {
    case 'localSettings':
    case 'userSettings':
    case 'projectSettings': {
      // Note: Typescript doesn't know that rule conforms to `PermissionRuleFromEditableSettings` even when we switch on `rule.source`
      deletePermissionRuleFromSettings(
        rule as PermissionRuleFromEditableSettings,
      )
      break
    }
    case 'cliArg':
    case 'session': {
      // No action needed for in-memory sources - not persisted to disk
      break
    }
  }

  // Update React state with updated context
  setToolPermissionContext(updatedContext)
}

/**
 * Helper to convert PermissionRule array to PermissionUpdate array
 */
function convertRulesToUpdates(
  rules: PermissionRule[],
  updateType: 'addRules' | 'replaceRules',
): PermissionUpdate[] {
  // Group rules by source and behavior
  const grouped = new Map<string, PermissionRuleValue[]>()

  for (const rule of rules) {
    const key = `${rule.source}:${rule.ruleBehavior}`
    if (!grouped.has(key)) {
      grouped.set(key, [])
    }
    grouped.get(key)!.push(rule.ruleValue)
  }

  // Convert to PermissionUpdate array
  const updates: PermissionUpdate[] = []
  for (const [key, ruleValues] of grouped) {
    const [source, behavior] = key.split(':')
    updates.push({
      type: updateType,
      rules: ruleValues,
      behavior: behavior as PermissionBehavior,
      destination: source as PermissionUpdateDestination,
    })
  }

  return updates
}

/**
 * Apply permission rules to context (additive - for initial setup)
 */
export function applyPermissionRulesToPermissionContext(
  toolPermissionContext: ToolPermissionContext,
  rules: PermissionRule[],
): ToolPermissionContext {
  const updates = convertRulesToUpdates(rules, 'addRules')
  return applyPermissionUpdates(toolPermissionContext, updates)
}

/**
 * Sync permission rules from disk (replacement - for settings changes)
 */
export function syncPermissionRulesFromDisk(
  toolPermissionContext: ToolPermissionContext,
  rules: PermissionRule[],
): ToolPermissionContext {
  let context = toolPermissionContext

  // When allowManagedPermissionRulesOnly is enabled, clear all non-policy sources
  if (shouldAllowManagedPermissionRulesOnly()) {
    const sourcesToClear: PermissionUpdateDestination[] = [
      'userSettings',
      'projectSettings',
      'localSettings',
      'cliArg',
      'session',
    ]
    const behaviors: PermissionBehavior[] = ['allow', 'deny', 'ask']

    for (const source of sourcesToClear) {
      for (const behavior of behaviors) {
        context = applyPermissionUpdate(context, {
          type: 'replaceRules',
          rules: [],
          behavior,
          destination: source,
        })
      }
    }
  }

  // Clear all disk-based source:behavior combos before applying new rules.
  // Without this, removing a rule from settings (e.g. deleting a deny entry)
  // would leave the old rule in the context because convertRulesToUpdates
  // only generates replaceRules for source:behavior pairs that have rules —
  // an empty group produces no update, so stale rules persist.
  const diskSources: PermissionUpdateDestination[] = [
    'userSettings',
    'projectSettings',
    'localSettings',
  ]
  for (const diskSource of diskSources) {
    for (const behavior of ['allow', 'deny', 'ask'] as PermissionBehavior[]) {
      context = applyPermissionUpdate(context, {
        type: 'replaceRules',
        rules: [],
        behavior,
        destination: diskSource,
      })
    }
  }

  const updates = convertRulesToUpdates(rules, 'replaceRules')
  return applyPermissionUpdates(context, updates)
}

/**
 * Extract updatedInput from a permission result, falling back to the original input.
 * Handles the case where some PermissionResult variants don't have updatedInput.
 */
function getUpdatedInputOrFallback(
  permissionResult: PermissionResult,
  fallback: Record<string, unknown>,
): Record<string, unknown> {
  return (
    ('updatedInput' in permissionResult
      ? permissionResult.updatedInput
      : undefined) ?? fallback
  )
}
