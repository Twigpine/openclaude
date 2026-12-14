import { OutputLine } from '../../components/shell/OutputLine.js'
import { jsonStringify } from '../../utils/slowOperations.js'
import type { Output } from './ListMcpResourceTemplatesTool.js'

export function renderToolResultMessage(
  rows: Output,
  _progress: unknown,
  { verbose }: { verbose: boolean },
) {
  return <OutputLine content={jsonStringify(rows, null, 2)} verbose={verbose} />
}
