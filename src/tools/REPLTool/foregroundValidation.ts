import type { Tool } from '../../Tool.js'

export function validateReplForegroundOnlyInput(tool: Pick<Tool, 'name' | 'isMcp'>, input: unknown): void {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) return
  const record = input as Record<string, unknown>
  if ('run_in_background' in record && !(tool.isMcp && record.run_in_background === false)) {
    throw new Error(`${tool.name} run_in_background is unavailable inside REPL foreground scripts`)
  }
  if (tool.name === 'Agent') {
    for (const key of ['name', 'team_name', 'mode', 'isolation', 'model'] as const) {
      if (record[key] !== undefined) {
        throw new Error(`Agent ${key} override is unavailable inside REPL foreground scripts`)
      }
    }
  }
}
