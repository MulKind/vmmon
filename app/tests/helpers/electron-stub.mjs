// Minimal Electron replacement so main-process modules can run under `node --test`.
export const app = {
  getPath: () => process.env.VMMON_TEST_USERDATA,
  getAppPath: () => process.cwd(),
  getVersion: () => '0.0.0-test'
}
export const safeStorage = {
  isEncryptionAvailable: () => true,
  encryptString: (s) => Buffer.from('E' + s),
  decryptString: (b) => {
    if (globalThis.__decryptFails) throw new Error('keychain locked')
    return b.toString().slice(1)
  }
}
export class Notification {
  static isSupported() {
    return false
  }
}
export const session = { fromPartition: () => ({ clearStorageData: async () => {} }) }
