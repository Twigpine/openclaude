import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { Script } from 'node:vm'

const yaml = readFileSync(new URL('../../.github/workflows/moderate-contributions.yml', import.meta.url), 'utf8')
const workflow = Bun.YAML.parse(yaml) as {
  on: Record<string, { types: string[] }>
  permissions: Record<string, string>
  jobs: {
    moderate: {
      if: string
      permissions: Record<string, string>
      steps: { run: string }[]
    }
  }
}
const job = workflow.jobs.moderate
const source = job.steps[0]!.run.match(/^node <<'NODE'\n([\s\S]*)\nNODE\s*$/)![1]!
const script = new Script(source)
const sender = { id: 123 }
const other = { id: 456 }
const issue = { user: sender, number: 17 }
const pr = { user: sender, number: 42 }
const comment = { user: sender, node_id: 'C_13', body: 'arbitrary text' }
const rule = { until: 'permanent', reason: 'SPAM', mode: 'enforce' }

// Execute the workflow's Node step with synthetic events and no real API client.
function run(
  kind: string,
  payload: object,
  rules: unknown = { 123: rule },
  { minimized = true, repository = {} }: { minimized?: boolean; repository?: object } = {},
) {
  const calls: string[][] = []
  const reads: string[][] = []
  const messages: string[] = []
  const done = Symbol('exit')
  const modules = {
    'node:fs': { readFileSync: () => JSON.stringify({ sender, ...payload }) },
    'node:child_process': {
      execFileSync(command: string, args: string[]) {
        if (args[1] === 'graphql' && args[3]?.startsWith('query=query ')) {
          reads.push([command, ...args])
          return JSON.stringify({ data: { repository: {
            main: { id: 'main' },
            workflow: { __typename: 'Blob' },
            rules: { text: JSON.stringify(rules), isTruncated: false },
            ...repository,
          } } })
        }
        calls.push([command, ...args])
        return JSON.stringify({ data: { minimizeComment: { minimizedComment: { isMinimized: minimized } } } })
      },
    },
  }
  try {
    script.runInNewContext({
      require: (name: keyof typeof modules) => modules[name],
      console: { log: (...args: string[]) => messages.push(args.join(' ')) },
      process: {
        env: { GITHUB_REPOSITORY: 'Twigpine/openclaude', GITHUB_EVENT_NAME: kind },
        exit(code: number) {
          expect(code).toBe(0)
          throw done
        },
      },
    })
  } catch (error) {
    if (error !== done) throw error
  }
  expect(reads).toHaveLength(1)
  const query = reads[0]![4]!
  expect(query).toContain('ref(qualifiedName: "refs/heads/main")')
  expect(query).toContain('refs/heads/main:.github/workflows/moderate-contributions.yml')
  expect(query).toContain('refs/heads/main:.github/moderation/rules.json')
  return { calls, messages }
}

describe('OpenClaude contribution moderation', () => {
  test('keeps write access separate from checkout and fork review events', () => {
    expect(workflow.permissions).toEqual({})
    expect(job.permissions).toEqual({ contents: 'read', issues: 'write', 'pull-requests': 'write' })
    expect(yaml).not.toMatch(/\b(vars|secrets)\s*[.\[]/)
    expect(job.steps).toHaveLength(1)
    expect(source).not.toContain('${{')
    expect(workflow.on.pull_request_target?.types).toEqual(['opened', 'reopened'])
    expect(workflow.on.issue_comment?.types).toEqual(['created', 'edited'])
    expect(job.if).toContain("github.repository_id == '1197990888'")
    expect(job.if).toContain('github.event.pull_request.head.repo.id == github.event.repository.id')
  })

  test('the checked-in rules use account IDs and valid moderation options', () => {
    const rules = JSON.parse(readFileSync(new URL('../../.github/moderation/rules.json', import.meta.url), 'utf8'))
    expect(rules).toBeObject()
    expect(Array.isArray(rules)).toBe(false)
    for (const id of Object.keys(rules)) {
      expect(id).toMatch(/^[1-9]\d*$/)
      expect(Number.isSafeInteger(Number(id))).toBe(true)
      const user = { id: Number(id) }
      run('issues', { sender: user, issue: { ...issue, user } }, rules)
    }
  })

  test('only uses main even when the PR proposes a rule for its own author', () => {
    const pull_request = { ...pr, head: { ref: 'change-rules', sha: 'abc' } }
    expect(run('pull_request_target', { pull_request, rules: { 123: rule } }, {}).calls).toEqual([])
    for (const invalid of [null, [], 'invalid']) {
      expect(() => run('issues', { issue }, invalid)).toThrow('moderation rules object')
    }
  })

  test('skips only pre-install reviews when main exists and both files are absent', () => {
    const missing = { workflow: null, rules: null }
    const payload = { pull_request: pr, review: comment, comment }
    for (const kind of ['pull_request_review', 'pull_request_review_comment']) {
      const result = run(kind, payload, {}, { repository: missing })
      expect(result.calls).toEqual([])
      expect(result.messages[0]).toContain('before moderation is installed')
      expect(() => run(kind, payload, {}, { repository: { ...missing, main: null } })).toThrow('main branch')
      for (const repository of [{ rules: null }, { workflow: null }, { rules: { text: '{}', isTruncated: true } }]) {
        expect(() => run(kind, payload, {}, { repository })).toThrow('moderation files')
      }
    }
    expect(() => run('issues', { issue }, {}, { repository: missing })).toThrow('moderation files')
  })

  test('skips unlisted and expired accounts, defaults to preview and rejects invalid rules', () => {
    for (const rules of [{}, { 1234: rule }, { 123: { ...rule, until: '2000-01-01' } }]) {
      expect(run('issues', { issue }, rules).calls).toEqual([])
    }
    const preview = run('issues', { issue }, { 123: { until: '2999-01-01', reason: 'SPAM' } })
    expect(preview).toEqual({ calls: [], messages: ['Preview: close issues #17'] })
    for (const bad of [{ until: '2999-02-30' }, { reason: 'other' }, { mode: 'on' }]) {
      expect(() => run('issues', { issue }, { 123: { ...rule, ...bad } })).toThrow()
    }
  })

  test('closes only the listed sender’s own issues and PRs', () => {
    expect(run('issues', { issue }).calls).toEqual([[
      'gh', 'api', '--method', 'PATCH', 'repos/Twigpine/openclaude/issues/17',
      '-f', 'state=closed', '-f', 'state_reason=not_planned', '--silent',
    ]])
    expect(run('pull_request_target', { pull_request: pr }).calls).toEqual([[
      'gh', 'api', '--method', 'PATCH', 'repos/Twigpine/openclaude/pulls/42',
      '-f', 'state=closed', '--silent',
    ]])
    expect(run('issues', { issue, sender: other }, { 456: rule }).calls).toEqual([])
    expect(run('pull_request_target', { pull_request: { ...pr, user: other } }).calls).toEqual([])
  })

  test('minimizes only the comment or review, never the parent thread', () => {
    for (const [kind, payload] of [
      ['issue_comment', { issue: { ...issue, user: other }, comment }],
      ['issue_comment', { issue: { ...issue, pull_request: {} }, comment }],
      ['pull_request_review_comment', { pull_request: pr, comment }],
      ['pull_request_review', { pull_request: pr, review: comment }],
    ] as const) {
      const { calls } = run(kind, payload)
      expect(calls).toHaveLength(1)
      expect(calls[0]?.slice(0, 3)).toEqual(['gh', 'api', 'graphql'])
      expect(calls[0]).toContain('id=C_13')
      expect(calls[0]).toContain('reason=SPAM')
      expect(calls[0]?.join(' ')).not.toContain(comment.body)
    }
    expect(run('issue_comment', { issue, comment: { ...comment, user: other } }).calls).toEqual([])
    expect(run('pull_request_review', { review: { ...comment, body: '' } }).calls).toEqual([])
    expect(() => run('issue_comment', { comment }, undefined, { minimized: false })).toThrow('did not minimize')
  })
})
