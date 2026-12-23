import type { z } from 'zod/v4'
import type {
  SDKControlCancelRequestSchema,
  SDKControlInitializeRequestSchema,
  SDKControlInitializeResponseSchema,
  SDKControlMcpSetServersResponseSchema,
  SDKControlPermissionRequestSchema,
  SDKControlResponseSchema,
  SDKControlReloadPluginsResponseSchema,
} from './controlSchemas.js'
import type { SDKPartialAssistantMessageSchema } from './coreSchemas.js'

/*
 * The control schema source does not yet cover every request subtype handled by
 * print.ts, so aggregate request and transport types remain permissive.
 */
/* eslint-disable @typescript-eslint/no-explicit-any */

type InferSchema<T extends () => z.core.$ZodType> = z.infer<ReturnType<T>>

export type SDKControlInitializeRequest = InferSchema<
  typeof SDKControlInitializeRequestSchema
>
export type SDKControlInitializeResponse = InferSchema<
  typeof SDKControlInitializeResponseSchema
>
export type SDKControlPermissionRequest = InferSchema<
  typeof SDKControlPermissionRequestSchema
>
export type SDKControlMcpSetServersResponse = InferSchema<
  typeof SDKControlMcpSetServersResponseSchema
>
export type SDKControlReloadPluginsResponse = InferSchema<
  typeof SDKControlReloadPluginsResponseSchema
>
export type SDKControlRequestInner = any
export type SDKControlRequest = any
export type SDKControlResponse = InferSchema<
  typeof SDKControlResponseSchema
>
export type SDKControlCancelRequest = InferSchema<
  typeof SDKControlCancelRequestSchema
>
export type StdinMessage = any
export type StdoutMessage = any
export type SDKPartialAssistantMessage = InferSchema<
  typeof SDKPartialAssistantMessageSchema
>
