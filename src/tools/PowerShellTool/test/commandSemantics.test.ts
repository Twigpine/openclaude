import { describe, expect, test } from 'bun:test'
import { interpretCommandResult } from '../commandSemantics.js'

// ---------------------------------------------------------------------------
// interpretCommandResult — PowerShell exit-code semantics per command
// ---------------------------------------------------------------------------

describe('interpretCommandResult (PowerShell)', () => {
  describe('default semantics', () => {
    test('exit code 0 = success', () => {
      const result = interpretCommandResult('python script.py', 0, '', '')
      expect(result.isError).toBe(false)
    })

    test('exit code 1 = error for a plain command', () => {
      const result = interpretCommandResult('python script.py', 1, '', '')
      expect(result.isError).toBe(true)
    })
  })

  describe('grep / robocopy (existing behavior)', () => {
    test('grep exit code 1 = no matches (not error)', () => {
      const result = interpretCommandResult('grep foo file.txt', 1, '', '')
      expect(result.isError).toBe(false)
    })

    test('robocopy exit code 1 = files copied (not error)', () => {
      const result = interpretCommandResult('robocopy src dst', 1, '', '')
      expect(result.isError).toBe(false)
    })
  })

  // The reported bug (#1436) was observed on Windows with `uvx ruff check --fix`.
  describe('linters, test-runners, and package runners', () => {
    test('ruff exit code 1 = violations found (not error)', () => {
      const result = interpretCommandResult('ruff check --fix', 1, 'F401\n', '')
      expect(result.isError).toBe(false)
      expect(result.message).toContain('violations')
    })

    test('ruff exit code 2 = real error', () => {
      const result = interpretCommandResult('ruff check .', 2, '', 'invalid config')
      expect(result.isError).toBe(true)
      expect(result.message).toContain('exit code 2')
    })

    test('ruff.exe strips suffix and inherits lint semantics', () => {
      const result = interpretCommandResult('ruff.exe check .', 1, '', '')
      expect(result.isError).toBe(false)
    })

    test('eslint exit code 1 = lint problems (not error)', () => {
      const result = interpretCommandResult('eslint src/', 1, '', '')
      expect(result.isError).toBe(false)
    })

    test('eslint exit code 2 = fatal config error', () => {
      const result = interpretCommandResult('eslint src/', 2, '', 'Cannot read config')
      expect(result.isError).toBe(true)
      expect(result.message).toContain('exit code 2')
    })

    test('additional linters and formatters report exit 1 as diagnostics', () => {
      for (const command of [
        'flake8 .',
        'biome check .',
        'mypy .',
        'pyright',
        'prettier --check .',
        'black --check .',
      ]) {
        const result = interpretCommandResult(command, 1, 'diagnostics', '')
        expect(result.isError).toBe(false)
      }
    })

    test('test runners report exit 1 as test failures', () => {
      for (const command of ['pytest', 'jest', 'vitest run']) {
        const result = interpretCommandResult(command, 1, '1 failed', '')
        expect(result.isError).toBe(false)
      }
    })

    test('tsc diagnostic exits report type errors while usage failures stay errors', () => {
      expect(
        interpretCommandResult('tsc --build', 1, 'error TS2322', '').isError,
      ).toBe(false)
      expect(
        interpretCommandResult('tsc --noEmit', 2, 'error TS2322', '').isError,
      ).toBe(false)
      expect(
        interpretCommandResult('tsc --bogus', 1, '', 'unknown option').isError,
      ).toBe(true)
      expect(
        interpretCommandResult(
          'tsc --bogus',
          1,
          '',
          "error TS5023: Unknown compiler option '--bogus'.",
        ).isError,
      ).toBe(true)
    })

    test('pylint diagnostic bits are reported, usage-error bit is an error', () => {
      expect(
        interpretCommandResult('pylint app.py', 30, 'E/W/R/C', '').isError,
      ).toBe(false)
      expect(
        interpretCommandResult('pylint --bogus', 32, '', 'usage error').isError,
      ).toBe(true)
    })

    test('uvx ruff check inherits ruff semantics: exit 1 not error', () => {
      const result = interpretCommandResult('uvx ruff check --fix', 1, '', '')
      expect(result.isError).toBe(false)
    })

    test('npx eslint inherits eslint semantics: exit 1 not error', () => {
      const result = interpretCommandResult('npx eslint .', 1, '', '')
      expect(result.isError).toBe(false)
    })

    test('npx with flags before the tool still unwraps', () => {
      const result = interpretCommandResult('npx -y eslint .', 1, '', '')
      expect(result.isError).toBe(false)
    })

    test('value-taking wrapper flags skip their values before resolving the tool', () => {
      const cases = [
        ['npx -p typescript tsc --noEmit', 2],
        ['uvx --from ruff ruff check .', 1],
        ['pipx run --spec ruff ruff check .', 1],
        ['uvx --python 3.12 ruff check .', 1],
        ['uvx --cache-dir C:\\tmp\\uv-cache ruff check .', 1],
        ['uvx --env-file .env ruff check .', 1],
      ] as const
      for (const [command, exitCode] of cases) {
        const result = interpretCommandResult(command, exitCode, 'diagnostics', '')
        expect(result.isError).toBe(false)
      }
    })

    test('environment prefixes with Windows paths keep diagnostic semantics', () => {
      const cases = [
        ['PYTHONPATH=C:\\repo pytest tests/', 1],
        ['env -- RUFF_CACHE_DIR=C:\\tmp\\ruff ruff check .', 1],
        ['env --split-string="RUFF_CACHE_DIR=C:\\tmp\\ruff ruff check ."', 1],
      ] as const
      for (const [command, exitCode] of cases) {
        const result = interpretCommandResult(command, exitCode, 'diagnostics', '')
        expect(result.isError).toBe(false)
      }
    })

    test('failed setup before && does not inherit linter semantics', () => {
      for (const [command, stdout] of [
        ['Set-Location missing && ruff check .', ''],
        ['cd missing && ruff check .', ''],
        ['Set-Location missing & ruff check .', ''],
        ['Write-Output setup; Set-Location missing && ruff check .', 'setup\n'],
      ] as const) {
        const result = interpretCommandResult(
          command,
          1,
          stdout,
          'Set-Location: Cannot find path missing because it does not exist.',
        )
        expect(result.isError).toBe(true)
      }
    })

    test('alias-invoked setup failures match resolved cmdlet errors', () => {
      for (const [command, stderr] of [
        [
          'cd missing && ruff check .',
          'Set-Location : Cannot find path missing because it does not exist.',
        ],
        [
          'cat missing | ruff check .',
          'Get-Content : Cannot find path missing because it does not exist.',
        ],
      ] as const) {
        const result = interpretCommandResult(command, 1, '', stderr)
        expect(result.isError).toBe(true)
      }
    })

    test('external setup failures before pipelines use default error semantics', () => {
      const result = interpretCommandResult(
        'python missing.py | ruff check .',
        1,
        '',
        "python: can't open file 'missing.py': [Errno 2] No such file or directory",
      )
      expect(result.isError).toBe(true)
    })

    test('silent short-circuited setup before && stays a command error', () => {
      for (const command of [
        '$false && ruff check .',
        'Test-Path missing && ruff check .',
        'Set-Location missing && ruff check .',
      ]) {
        const result = interpretCommandResult(command, 1, '', '')
        expect(result.isError).toBe(true)
      }
    })

    test('merged-output setup failures do not inherit linter semantics', () => {
      for (const [command, stdout] of [
        [
          'Write-Output setup; Set-Location missing && ruff check .',
          'setup\nSet-Location: Cannot find path missing because it does not exist.\n',
        ],
        [
          'Write-Output setup; Get-Content missing | ruff check .',
          'setup\nGet-Content: Cannot find path missing because it does not exist.\n',
        ],
        [
          'badcmd | pytest',
          'badcmd: The term badcmd is not recognized as a name of a cmdlet\n',
        ],
      ] as const) {
        const result = interpretCommandResult(command, 1, stdout, '')
        expect(result.isError).toBe(true)
      }
    })

    test('silent failed pipeline input stays a command error', () => {
      for (const command of [
        '$false | pytest',
        'Test-Path missing | ruff check .',
      ]) {
        const result = interpretCommandResult(command, 1, '', '')
        expect(result.isError).toBe(true)
      }
    })

    test('successful setup before && lets linter diagnostics through', () => {
      const result = interpretCommandResult('Set-Location src && ruff check .', 1, 'F401', '')
      expect(result.isError).toBe(false)
    })

    test('successful setup with empty diagnostic output keeps diagnostic semantics', () => {
      const result = interpretCommandResult('Write-Output hi && ruff check .', 1, '', '')
      expect(result.isError).toBe(false)
    })

    test('newline-separated linter command keeps diagnostics semantics', () => {
      const result = interpretCommandResult('Set-Location src\nruff check .', 1, 'F401', '')
      expect(result.isError).toBe(false)
    })

    test('bare ampersand-separated linter command keeps diagnostics semantics', () => {
      const result = interpretCommandResult('Set-Location src & ruff check .', 1, 'F401', '')
      expect(result.isError).toBe(false)
    })

    test('call-operator invocations keep diagnostic semantics', () => {
      const cases = [
        ['& ruff check .', 1],
        ['& ".\\node_modules\\.bin\\eslint.cmd" .', 1],
        ['& ".\\venv\\Scripts\\pytest"', 1],
        ['& npm test', 1],
        ['. ".\\node_modules\\.bin\\eslint.cmd" .', 1],
      ] as const
      for (const [command, exitCode] of cases) {
        const result = interpretCommandResult(command, exitCode, 'diagnostics', '')
        expect(result.isError).toBe(false)
      }
    })

    test('diagnostics after successful setup can mention missing files', () => {
      for (const command of [
        'Set-Location src && pytest',
        'Set-Location src && ruff check .',
        'pytest -k "missing|fixture"',
        'pytest -k "missing&&fixture"',
      ]) {
        const result = interpretCommandResult(
          command,
          1,
          '',
          'FileNotFoundError: File not found: fixture.txt',
        )
        expect(result.isError).toBe(false)
      }
    })

    test('failed pipeline input does not inherit linter semantics', () => {
      for (const [command, stderr] of [
        [
          'Get-Content missing | ruff check .',
          'Get-Content: Cannot find path missing because it does not exist.',
        ],
        [
          'badcmd | pytest',
          'badcmd: The term badcmd is not recognized as a name of a cmdlet',
        ],
        [
          'Write-Output setup; Get-Content missing | ruff check .',
          'Get-Content: Cannot find path missing because it does not exist.',
        ],
      ] as const) {
        const stdout = command.startsWith('Write-Output setup') ? 'setup\n' : ''
        const result = interpretCommandResult(command, 1, stdout, stderr)
        expect(result.isError).toBe(true)
      }
    })

    // #1846 review: Windows npm-installed tools/wrappers are invoked via `.cmd`
    // shims. These must normalize the same way `.exe` does, or the exit-1 lint
    // fix regresses on the PowerShell path (they fell back to default and
    // reported isError: true).
    test('eslint.cmd shim strips suffix and inherits lint semantics', () => {
      const result = interpretCommandResult('eslint.cmd src/', 1, '', '')
      expect(result.isError).toBe(false)
    })

    test('ruff.cmd shim strips suffix and inherits lint semantics', () => {
      const result = interpretCommandResult('ruff.cmd check .', 1, '', '')
      expect(result.isError).toBe(false)
    })

    test('path-prefixed eslint.cmd shim inherits lint semantics', () => {
      const result = interpretCommandResult(
        '.\\node_modules\\.bin\\eslint.cmd .',
        1,
        '',
        '',
      )
      expect(result.isError).toBe(false)
    })

    test('npx.cmd wrapper shim unwraps to eslint semantics: exit 1 not error', () => {
      const result = interpretCommandResult('npx.cmd eslint .', 1, '', '')
      expect(result.isError).toBe(false)
    })
  })
})
