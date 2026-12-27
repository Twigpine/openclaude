import { describe, expect, test } from 'bun:test'
import { extractHeredocs, restoreHeredocs } from '../heredoc.js'

describe('restoreHeredocs', () => {
  test('preserves dollar replacement patterns ($&, $$, $`, $1) in heredoc bodies', () => {
    const command = [
      "cat <<'EOF'",
      'match=$&',
      'pid=$$',
      'before=$`',
      'group=$1',
      'EOF',
    ].join('\n')

    const { processedCommand, heredocs } = extractHeredocs(command)
    expect(heredocs.size).toBe(1)

    const [restored] = restoreHeredocs([processedCommand], heredocs)
    expect(restored).toBe(command)
  })

  test('preserves dollar replacement patterns when heredoc is followed by another command', () => {
    const command = [
      "cat <<'EOF' && echo done",
      'literal $& and $$ and $`',
      'EOF',
    ].join('\n')

    const { processedCommand, heredocs } = extractHeredocs(command)
    expect(heredocs.size).toBe(1)

    const [restored] = restoreHeredocs([processedCommand], heredocs)
    expect(restored).toBe(
      ["cat <<'EOF'", 'literal $& and $$ and $`', 'EOF && echo done'].join(
        '\n',
      ),
    )
  })

  test("preserves $' replacement pattern when restoring placeholders directly", () => {
    const fullText = "<<'EOF'\nafter=$'\nEOF"
    const heredocs = new Map([
      [
        '__HEREDOC_0_test__',
        {
          fullText,
          delimiter: 'EOF',
          operatorStartIndex: 4,
          operatorEndIndex: 11,
          contentStartIndex: 11,
          contentEndIndex: 24,
        },
      ],
    ])

    const [restored] = restoreHeredocs(
      ['cat __HEREDOC_0_test__ && echo after'],
      heredocs,
    )
    expect(restored).toBe(`cat ${fullText} && echo after`)
  })
})
