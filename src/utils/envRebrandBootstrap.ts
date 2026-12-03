/**
 * Import-time bootstrap for the legacy env-name compatibility bridge.
 *
 * Must be imported before any module that snapshots `process.env` at load
 * time. Keep this module side-effect-only so the pure helpers in
 * envRebrand.ts remain safe to import from tests.
 */
import { applyLegacyEnvAliases } from './envRebrand.js'

// eslint-disable-next-line custom-rules/no-top-level-side-effects
applyLegacyEnvAliases()
