import {
  ErrorCode,
  type ListResourcesResult,
  ListResourcesResultSchema,
  type ListResourceTemplatesResult,
  ListResourceTemplatesResultSchema,
  type ResourceTemplate,
} from '@modelcontextprotocol/sdk/types.js'
import { partiallySanitizeUnicode } from '../../utils/sanitization.js'
import { jsonStringify } from '../../utils/slowOperations.js'
import type { ConnectedMCPServer, MCPServerConnection, ServerResource } from './types.js'

/**
 * MCP discovery responses are controlled by external servers. One hundred
 * pages matches the repository's other bounded cursor traversal, while 10,000
 * aggregate items prevents an unbounded server from retaining unlimited tool
 * schemas/resource metadata/prompt definitions in a single cached fetch.
 */
export const MCP_LIST_PAGE_LIMIT = 100
export const MCP_LIST_ITEM_LIMIT = 10_000

type McpListMethod =
  | 'tools/list'
  | 'resources/list'
  | 'resources/templates/list'
  | 'prompts/list'

export type McpListRequest<TMethod extends McpListMethod> =
  | { method: TMethod }
  | { method: TMethod; params: { cursor: string } }

type McpListPaginationOptions<TMethod extends McpListMethod, TSchema, TPage, TItem> = {
  method: TMethod
  resultSchema: TSchema
  requestPage: (
    request: McpListRequest<TMethod>,
    resultSchema: TSchema,
  ) => Promise<TPage>
  getItems: (page: TPage) => readonly TItem[]
  getNextCursor: (page: TPage) => unknown
  pageLimit?: number
  itemLimit?: number
}

/**
 * Traverse one MCP list operation atomically. The caller owns the page request
 * policy (tools/list retries each page; resources/list and prompts/list do not),
 * while this function owns cursor validation, ordering, and safety bounds.
 */
export async function paginateMcpList<
  TMethod extends McpListMethod,
  TSchema,
  TPage,
  TItem,
>({
  method,
  resultSchema,
  requestPage,
  getItems,
  getNextCursor,
  pageLimit = MCP_LIST_PAGE_LIMIT,
  itemLimit = MCP_LIST_ITEM_LIMIT,
}: McpListPaginationOptions<TMethod, TSchema, TPage, TItem>): Promise<TItem[]> {
  const items: TItem[] = []
  const usedCursors = new Set<string>()
  let cursor: string | undefined

  for (let pageNumber = 1; ; pageNumber++) {
    const request: McpListRequest<TMethod> =
      cursor === undefined
        ? { method }
        : { method, params: { cursor } }
    const page = await requestPage(request, resultSchema)
    const pageItems = getItems(page)

    if (items.length + pageItems.length > itemLimit) {
      throw new Error(
        `MCP ${method} pagination exceeded item limit (${itemLimit})`,
      )
    }
    items.push(...pageItems)

    const nextCursor = getNextCursor(page)
    if (nextCursor === undefined) {
      return items
    }
    if (typeof nextCursor !== 'string') {
      throw new Error(`MCP ${method} pagination returned malformed nextCursor`)
    }
    if (usedCursors.has(nextCursor)) {
      throw new Error(`MCP ${method} pagination repeated a cursor`)
    }
    if (pageNumber >= pageLimit) {
      throw new Error(
        `MCP ${method} pagination exceeded page limit (${pageLimit})`,
      )
    }

    usedCursors.add(nextCursor)
    cursor = nextCursor
  }
}

/**
 * List and annotate every resource exposed by one connected MCP server. Both
 * ordinary resource discovery and resource-backed skills share this exact
 * cursor traversal so their protocol behavior cannot drift.
 */
export async function listAllMcpResources(
  client: Extract<MCPServerConnection, { type: 'connected' }>,
  options?: { signal?: AbortSignal },
): Promise<ServerResource[]> {
  const resources = await paginateMcpList({
    method: 'resources/list',
    resultSchema: ListResourcesResultSchema,
    requestPage: async (request, resultSchema) =>
      (await client.client.request(request, resultSchema, {
        signal: options?.signal,
      })) as ListResourcesResult,
    getItems: result => result.resources,
    getNextCursor: result => result.nextCursor,
  })

  return resources.map(resource => ({
    ...resource,
    server: client.name,
  }))
}

function templateText(text: string): string {
  return partiallySanitizeUnicode(text)
    .replace(/\p{Cc}/gu, ' ')
    .slice(0, 2048)
    .replace(/\p{Cs}/gu, '') // Drop any surrogate split by the cap.
}

function projectTemplate(server: string, template: ResourceTemplate) {
  const { uriTemplate, name, title, description, mimeType, annotations } = template
  // Identifiers must round-trip to resources/read. Never normalize or truncate them.
  if (/\p{C}/u.test(uriTemplate) || /\p{C}/u.test(server)) {
    throw new Error('Unsafe MCP resource template identifier')
  }
  return {
    server,
    uriTemplate,
    name: templateText(name),
    title: title === undefined ? undefined : templateText(title),
    description: description === undefined ? undefined : templateText(description),
    mimeType: mimeType === undefined ? undefined : templateText(mimeType),
    // The SDK annotations schema strips all but audience, priority and lastModified.
    annotations,
  }
}

/** List live templates without retaining icons, _meta or partial traversals. */
export async function listAllMcpResourceTemplates(
  client: ConnectedMCPServer,
  signal: AbortSignal,
) {
  let bytes = 2 // JSON array brackets
  return paginateMcpList({
    method: 'resources/templates/list',
    resultSchema: ListResourceTemplatesResultSchema,
    requestPage: async (request, schema): Promise<ListResourceTemplatesResult> => {
      signal.throwIfAborted()
      try {
        return await client.client.request(request, schema, { signal })
      } catch (error) {
        // Only an unsupported first request is a legacy server. Never publish
        // a partial list when a subsequent page fails.
        if (!('params' in request) && error instanceof Error &&
            'code' in error && error.code === ErrorCode.MethodNotFound) {
          return { resourceTemplates: [] }
        }
        throw error
      }
    },
    getItems: page => page.resourceTemplates.map(template => {
      const row = projectTemplate(client.name, template)
      bytes += Buffer.byteLength(jsonStringify(row)) + (bytes > 2 ? 1 : 0)
      if (bytes > 1_000_000) {
        throw new Error('MCP resource template metadata exceeds 1,000,000 bytes')
      }
      return row
    }),
    getNextCursor: page => page.nextCursor,
  })
}
