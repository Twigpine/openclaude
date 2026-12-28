import { valid } from 'semver'
import type { Notification } from 'src/context/notifications.js'
import { getLatestVersion, shouldSkipVersion } from 'src/utils/autoUpdater.js'
import {
  getAutoUpdaterOptOutReason,
  getGlobalConfig,
  type ReleaseChannel,
  saveGlobalConfig,
  type UpdateCheckResult,
} from 'src/utils/config.js'
import {
  getCurrentInstallationType,
  type InstallationType,
} from 'src/utils/doctorDiagnostic.js'
import { gt } from 'src/utils/semver.js'
import { getInitialSettings } from 'src/utils/settings/settings.js'
import { getPublicBuildVersion } from 'src/utils/version.js'

export const UPDATE_CHECK_INTERVAL_MS = 24 * 60 * 60 * 1000

type UpdateAvailableDeps = {
  isOptedOut: () => boolean
  getCurrentVersion: () => string
  getChannel: () => ReleaseChannel
  getInstallationType: () => Promise<InstallationType>
  readLastCheck: (channel: ReleaseChannel) => UpdateCheckResult | undefined
  saveLastCheck: (channel: ReleaseChannel, check: UpdateCheckResult) => void
  fetchLatestVersion: (channel: ReleaseChannel) => Promise<string | null>
  shouldSkipVersion: (version: string) => boolean
  now: () => number
}

const defaultDeps: UpdateAvailableDeps = {
  isOptedOut: () => getAutoUpdaterOptOutReason() !== null,
  // Not MACRO.VERSION: that is a fixed 99.0.0 compatibility version, which no
  // release would ever be newer than.
  getCurrentVersion: getPublicBuildVersion,
  getChannel: () => getInitialSettings()?.autoUpdatesChannel ?? 'latest',
  getInstallationType: getCurrentInstallationType,
  readLastCheck: channel => getGlobalConfig().lastUpdateChecks?.[channel],
  saveLastCheck: (channel, check) =>
    saveGlobalConfig(current => ({
      ...current,
      lastUpdateChecks: { ...current.lastUpdateChecks, [channel]: check },
    })),
  fetchLatestVersion: getLatestVersion,
  shouldSkipVersion,
  now: Date.now,
}

/**
 * Tells the user a newer release exists. It never installs anything: the user
 * decides when to run /update.
 *
 * The registry is asked at most once per day. The answer is cached so the
 * notice still shows on every startup in between without a network request.
 */
export async function getUpdateAvailableNotification(
  overrides: Partial<UpdateAvailableDeps> = {},
): Promise<Notification | null> {
  const deps = { ...defaultDeps, ...overrides }
  if (deps.isOptedOut()) return null

  const currentVersion = deps.getCurrentVersion()
  const isOffered = (version: string | null): version is string =>
    version !== null &&
    gt(version, currentVersion) &&
    !deps.shouldSkipVersion(version)

  const channel = deps.getChannel()
  const cached = deps.readLastCheck(channel)
  const age = cached ? deps.now() - cached.checkedAt : -1
  // A negative age means the clock moved backwards, so check again.
  const isFresh = age >= 0 && age < UPDATE_CHECK_INTERVAL_MS
  let latestVersion = cached?.latestVersion ?? null

  if (isFresh && !isOffered(latestVersion)) return null

  // /update refuses to touch source checkouts, so don't point users at it.
  if ((await deps.getInstallationType()) === 'development') return null

  if (!isFresh) {
    const fetched = await deps.fetchLatestVersion(channel)
    // Keep the previous answer when the registry can't be reached, and still
    // record the attempt so offline machines don't retry on every startup.
    latestVersion = (fetched && valid(fetched)) || latestVersion
    deps.saveLastCheck(channel, { checkedAt: deps.now(), latestVersion })
  }

  if (!isOffered(latestVersion)) return null

  return {
    key: 'update-available',
    text: `Update available: ${currentVersion} → ${latestVersion} · Run /update`,
    priority: 'low',
    timeoutMs: 15_000,
  }
}
