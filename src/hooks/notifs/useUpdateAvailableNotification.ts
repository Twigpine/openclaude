import { useStartupNotification } from './useStartupNotification.js'
import { getUpdateAvailableNotification } from './updateAvailableNotification.js'

export function useUpdateAvailableNotification(): void {
  useStartupNotification(getUpdateAvailableNotification)
}
