import { safeStorage } from 'electron'

/**
 * Checks whether Electron safeStorage is backed by a real OS keyring/keystore,
 * supporting both async and sync availability APIs and rejecting Linux's
 * unencrypted `basic_text` fallback.
 */
export async function isRealEncryptionAvailable(): Promise<boolean> {
  try {
    let available = false
    if (typeof safeStorage?.isAsyncEncryptionAvailable === 'function') {
      available = await safeStorage.isAsyncEncryptionAvailable()
    } else if (typeof safeStorage?.isEncryptionAvailable === 'function') {
      available = safeStorage.isEncryptionAvailable()
    }
    if (!available) return false
    if (
      process.platform === 'linux' &&
      typeof safeStorage?.getSelectedStorageBackend === 'function' &&
      safeStorage.getSelectedStorageBackend() === 'basic_text'
    ) {
      return false
    }
    return true
  } catch {
    return false
  }
}
