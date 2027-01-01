import { expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'

type Workflow = {
  jobs: { required: { needs: string[]; steps: { run?: string }[] } }
}

test.each([
  ['pr-checks', 'unit-tests'],
  ['install-hygiene', 'verify-published-install'],
  ['vscode-launcher', 'windows-launcher'],
])('%s rejects failed or unexpectedly skipped checks', async (file, job) => {
  const path = new URL(`../../.github/workflows/${file}.yml`, import.meta.url)
  const { jobs } = Bun.YAML.parse(await Bun.file(path).text()) as Workflow
  const run = jobs.required.steps.find(step => step.run)!.run!
  // Execute the actual Node heredoc with one job result varied at a time.
  const script = run.trim().split('\n').slice(1, -1).join('\n')
  function status(selected: boolean, result: string) {
    const flag = String(selected)
    const outputs = { code: flag, web: flag, install: flag, extension: flag }
    const results = Object.fromEntries(jobs.required.needs.map(name => {
      if (name === 'changes') return [name, { result: 'success', outputs }]
      const expected = selected || name === 'pr-intent-scan' ? 'success' : 'skipped'
      return [name, { result: name === job ? result : expected }]
    }))
    return spawnSync('node', ['-e', script], {
      env: { ...process.env, JOB_RESULTS: JSON.stringify(results), EVENT_NAME: 'pull_request' },
      timeout: 2_000,
    }).status
  }
  expect(status(false, 'skipped')).toBe(0)
  expect(status(true, 'success')).toBe(0)
  expect(status(true, 'skipped')).toBe(1)
  expect(status(true, 'failure')).toBe(1)
}, 10_000) // Four bounded Node invocations plus startup and assertion time.
