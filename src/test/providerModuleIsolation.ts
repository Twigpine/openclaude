import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { testReportStatus } from './testReport.js'

export const REAL_PROVIDER_TEST_CHILD_ENV =
  'OPENCLAUDE_REAL_PROVIDER_TEST_CHILD'
export const REAL_PROVIDER_TEST_TIMEOUT_MS = 30_000

type ProviderModule = Pick<
  typeof import('../utils/model/providers.js'),
  | 'getAPIProvider'
  | 'usesAnthropicAccountFlow'
  | 'isFirstPartyAnthropicProvider'
  | 'isCustomAnthropicProvider'
  | 'isGithubNativeAnthropicMode'
  | 'getAPIProviderForStatsig'
  | 'isFirstPartyAnthropicBaseUrl'
>

const PROVIDER_FUNCTIONS = [
  'getAPIProvider',
  'usesAnthropicAccountFlow',
  'isFirstPartyAnthropicProvider',
  'isCustomAnthropicProvider',
  'isGithubNativeAnthropicMode',
  'getAPIProviderForStatsig',
  'isFirstPartyAnthropicBaseUrl',
] as const satisfies readonly (keyof ProviderModule)[]

export function providerModuleIsMocked(
  loaded: ProviderModule,
  cacheBustedReal: ProviderModule,
): boolean {
  return PROVIDER_FUNCTIONS.some(
    name => String(loaded[name]) !== String(cacheBustedReal[name]),
  )
}

export async function runTestFileWithRealProviders(
  testFile: string,
  featureArgs: string[] = [],
): Promise<void> {
  const reportDir = await mkdtemp(join(tmpdir(), 'openclaude-test-report-'))
  const reportPath = join(reportDir, 'results.xml')
  // Bun consumes `--feature=` arguments under `bun test`, so they are absent
  // from process.argv. Callers that exercise feature-gated paths must pass
  // the flags explicitly so the isolated child runs with identical state.
  try {
    const child = Bun.spawn({
      cmd: [
        process.execPath,
        'test',
        testFile,
        ...featureArgs,
        '--reporter=junit',
        `--reporter-outfile=${reportPath}`,
      ],
      cwd: process.cwd(),
      env: {
        ...process.env,
        [REAL_PROVIDER_TEST_CHILD_ENV]: '1',
      },
      stdin: 'ignore',
      stdout: 'pipe',
      stderr: 'pipe',
      timeout: REAL_PROVIDER_TEST_TIMEOUT_MS,
      killSignal: process.platform === 'win32' ? undefined : 'SIGKILL',
    })
    const [exitCode, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ])
    const status = testReportStatus(await readFile(reportPath, 'utf8').catch(() => ''))
    if (exitCode !== 0 || status !== 'passed') {
      const reason = status === 'incomplete'
        ? 'Test runner exited without a complete JUnit report.'
        : status === 'failed' ? 'Test runner reported failures.' : ''
      throw new Error(
        `provider-isolated test process failed for ${testFile} (${exitCode})\n${reason}\n${stdout}\n${stderr}`,
      )
    }
  } finally {
    await rm(reportDir, { recursive: true, force: true })
  }
}
