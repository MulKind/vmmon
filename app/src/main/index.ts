import {
  app,
  BrowserWindow,
  clipboard,
  dialog,
  ipcMain,
  Menu,
  nativeImage,
  session,
  shell,
  Tray,
  type MenuItemConstructorOptions,
  type WebContents
} from 'electron'
import { join } from 'path'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'fs'
import { randomUUID } from 'crypto'
import { deflateSync } from 'zlib'
import { utils as sshUtils } from 'ssh2'
import {
  getStorageBackendName,
  isEncryptionSecure,
  redactCloudBillingAccount,
  redactVm,
  store
} from './store'
import {
  buildRedactedExportBundle,
  buildSafeKeyFilename,
  compareSemver,
  EXPECTED_AGENT_VERSION,
  isAllowedGcpConsoleSessionUrl,
  isSafeHttpUrl,
  parseImportBundle,
  resolveLoginItemPath,
  syncWindowsStartupLoginItem
} from './coreLogic'
import { aggregateMultiCloudByCurrency } from './cloudSigners'
import { manager } from './manager'
import { httpsWithFallback, parseServiceAccount } from './gcpBilling'
import { cloudBillingManager } from './cloudBilling'
import { notificationHub } from './notifier'
import { terminalManager } from './terminal'
import type {
  AppSnapshot,
  CloudBillingAccount,
  CreditGrant,
  ExportImportResult,
  GeneratedKey,
  PickedServiceAccountInfo,
  SecurityStatusInfo,
  ServiceOverride,
  Settings,
  TermOpenOptions,
  UpdateCheckResult,
  VmConfig
} from '@shared/types'

let win: BrowserWindow | null = null
let tray: Tray | null = null
let isQuitting = false
let shownTrayHint = false

function send(channel: string, ...args: unknown[]): void {
  if (win && !win.isDestroyed()) win.webContents.send(channel, ...args)
}

// ---------- Programmatic 32x32 PNG icon for window & system tray ----------

function crc32(buf: Buffer): number {
  let c = 0xffffffff
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i]
    for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (c & 1 ? 0xedb88320 : 0)
  }
  return (c ^ 0xffffffff) >>> 0
}

function pngChunk(type: string, data: Buffer): Buffer {
  const len = Buffer.alloc(4)
  len.writeUInt32BE(data.length, 0)
  const t = Buffer.from(type, 'ascii')
  const crc = Buffer.alloc(4)
  crc.writeUInt32BE(crc32(Buffer.concat([t, data])), 0)
  return Buffer.concat([len, t, data, crc])
}

function createAppIcon(): Electron.NativeImage {
  const W = 32
  const H = 32
  const raw = Buffer.alloc(H * (1 + W * 4))
  // Pulse waveform control points across x = 6..25
  const waveY = (x: number): number => {
    if (x < 7 || x > 24) return 15
    if (x <= 11) return 15 - (x - 7) * 1.5
    if (x <= 15) return 9 + (x - 11) * 2.5
    if (x <= 19) return 19 - (x - 15) * 3.0
    if (x <= 22) return 7 + (x - 19) * 2.7
    return 15
  }

  for (let y = 0; y < H; y++) {
    const row = y * (1 + W * 4)
    raw[row] = 0 // PNG filter: None
    for (let x = 0; x < W; x++) {
      const p = row + 1 + x * 4
      // Rounded square mask (radius 6)
      const dx = Math.max(0, 6 - x, x - 25)
      const dy = Math.max(0, 6 - y, y - 25)
      if (dx * dx + dy * dy > 36) {
        raw[p + 3] = 0
        continue
      }
      // Dark navy background
      let r = 13
      let g = 23
      let b = 44
      // Monitor frame (x: 4..27, y: 5..21) and stand (y: 22..26)
      const onFrame =
        ((y === 5 || y === 6 || y === 20 || y === 21) && x >= 4 && x <= 27) ||
        ((x === 4 || x === 5 || x === 26 || x === 27) && y >= 5 && y <= 21) ||
        ((x === 15 || x === 16) && y >= 22 && y <= 25) ||
        ((y === 25 || y === 26) && x >= 10 && x <= 21)
      if (onFrame) {
        r = 59
        g = 130
        b = 246 // #3b82f6
      }
      // Cyan pulse wave inside monitor
      if (x >= 7 && x <= 24 && y >= 7 && y <= 19) {
        const wy = waveY(x)
        if (Math.abs(y - wy) <= 1.25) {
          r = 34
          g = 211
          b = 238 // #22d3ee
        }
      }
      raw[p] = r
      raw[p + 1] = g
      raw[p + 2] = b
      raw[p + 3] = 255
    }
  }

  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(W, 0)
  ihdr.writeUInt32BE(H, 4)
  ihdr[8] = 8 // bit depth
  ihdr[9] = 6 // RGBA
  const png = Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', deflateSync(raw)),
    pngChunk('IEND', Buffer.alloc(0))
  ])
  return nativeImage.createFromBuffer(png)
}

function showMainWindow(): void {
  if (!win || win.isDestroyed()) {
    createWindow()
    return
  }
  if (!win.isVisible()) win.show()
  if (win.isMinimized()) win.restore()
  win.focus()
}

function updateTrayMenu(): void {
  if (!tray) return
  const stMap = new Map(manager.statuses().map((s) => [s.vmId, s.state]))
  const stateLabel: Record<string, string> = {
    connected: '🟢 在线',
    connecting: '🔵 连接中',
    'no-agent': '🟡 未装Agent',
    error: '🔴 异常',
    disconnected: '⚪ 未连接'
  }
  const vmItems: MenuItemConstructorOptions[] = store.vms.map((vm) => ({
    label: `${vm.name}  (${stateLabel[stMap.get(vm.id) || 'disconnected'] || '未连接'})`,
    click: () => {
      showMainWindow()
    }
  }))

  const onlineCount = manager.statuses().filter((s) => s.state === 'connected').length
  const accounts = store.cloudBillingAccounts
  const hasReal = accounts.some((account) => account.mode !== 'demo')
  const summaries = accounts
    .filter((account) => !hasReal || account.mode !== 'demo')
    .map((account) => store.cloudBillingSummaries[account.id])
    .filter(Boolean)
  const currencyGroups = aggregateMultiCloudByCurrency(summaries)
  const alerts = cloudBillingManager.getAlerts()
  const alertPrefix = alerts.some((a) => a.level === 'critical')
    ? '🚨 '
    : alerts.length > 0
      ? '⚠️ '
      : '💳 '
  const billingLine =
    currencyGroups.length > 0
      ? alertPrefix +
        currencyGroups
          .map((g) => `${g.currency} 本月 ${g.monthGrossCost.toFixed(2)} / 余 ${g.totalCreditRemaining.toFixed(2)}`)
          .join(' | ')
      : null
  tray.setToolTip(
    `VMMon · 云服务器监控 (${onlineCount}/${store.vms.length} 在线)` +
      (billingLine ? `\n${billingLine}` : '')
  )

  const menu = Menu.buildFromTemplate([
    {
      label: '打开 VMMon 主界面',
      click: () => showMainWindow()
    },
    ...(billingLine
      ? [
          {
            label: billingLine,
            click: () => {
              showMainWindow()
              send('nav:billing')
            }
          } as MenuItemConstructorOptions
        ]
      : []),
    { type: 'separator' },
    ...(vmItems.length
      ? vmItems
      : [{ label: '暂无虚拟机', enabled: false } as MenuItemConstructorOptions]),
    { type: 'separator' },
    {
      label: '重新连接所有虚拟机',
      click: () => manager.restartAll()
    },
    {
      label: '彻底退出 VMMon',
      click: () => {
        isQuitting = true
        app.quit()
      }
    }
  ])
  tray.setContextMenu(menu)
}

function setupTray(icon: Electron.NativeImage): void {
  if (tray) return
  tray = new Tray(icon)
  updateTrayMenu()
  tray.on('click', () => showMainWindow())
  tray.on('double-click', () => showMainWindow())
  tray.on('balloon-click', () => showMainWindow())
}

function createWindow(startHidden = false): void {
  const icon = createAppIcon()
  win = new BrowserWindow({
    width: 1440,
    height: 900,
    minWidth: 1100,
    minHeight: 700,
    show: !startHidden,
    title: 'VMMon',
    icon,
    backgroundColor: '#08080a',
    autoHideMenuBar: true,
    ...(process.platform === 'win32'
      ? {
          titleBarStyle: 'hidden' as const,
          titleBarOverlay: {
            color: '#08080a',
            symbolColor: '#a1a1aa',
            height: 40
          }
        }
      : {}),
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      webviewTag: true
    }
  })

  win.on('close', (e) => {
    if (!isQuitting && store.settings.closeToTray !== false) {
      e.preventDefault()
      win?.hide()
      if (!shownTrayHint && tray) {
        shownTrayHint = true
        try {
          tray.displayBalloon({
            iconType: 'info',
            title: 'VMMon 已收进系统托盘',
            content: '后台监控与 SSH 隧道仍在运行。单击托盘图标可恢复窗口，右键可彻底退出。'
          })
        } catch {
          /* ignore on platforms without balloon */
        }
      }
    }
  })

  win.on('closed', () => (win = null))
  const wcId = win.webContents.id
  // #1: Reclaim remote PTY channels on window destroy, renderer crash, or main-frame reload
  win.webContents.on('destroyed', () => terminalManager.closeAllForOwner(wcId))
  win.webContents.on('render-process-gone', () => terminalManager.closeAllForOwner(wcId))
  win.webContents.on('did-start-navigation', (_ev, _url, isInPlace, isMainFrame) => {
    if (isMainFrame && !isInPlace) terminalManager.closeAllForOwner(wcId)
  })
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (isSafeHttpUrl(url)) void shell.openExternal(url)
    return { action: 'deny' }
  })
  win.webContents.on('will-navigate', (ev, url) => {
    // N10: Strict origin comparison instead of startsWith prefix check
    if (process.env.ELECTRON_RENDERER_URL) {
      try {
        if (new URL(url).origin === new URL(process.env.ELECTRON_RENDERER_URL).origin) return
      } catch {
        /* ignore */
      }
    }
    ev.preventDefault()
  })
  if (process.env.ELECTRON_RENDERER_URL) void win.loadURL(process.env.ELECTRON_RENDERER_URL)
  else void win.loadFile(join(__dirname, '../renderer/index.html'))

  setupTray(icon)
}

// ---------- embedded browser (webview) hardening & proxy ----------

const proxiedSessions = new WeakSet<Electron.Session>()
const permissionHardenedSessions = new WeakSet<Electron.Session>()
const gcpSessionGuarded = new WeakSet<Electron.Session>()
const webviewPartitionByWcId = new Map<number, string>()
const popupWindowTimestamps = new Map<number, number[]>()
const GCP_CONSOLE_PARTITION = 'persist:gcp-console'

function hardenSessionPermissions(ses: Electron.Session): void {
  if (permissionHardenedSessions.has(ses)) return
  permissionHardenedSessions.add(ses)
  ses.setPermissionRequestHandler((_wc, _permission, callback) => {
    callback(false)
  })
  ses.setPermissionCheckHandler(() => false)
}

/**
 * #2: Enforce domain boundary for main-frame navigations inside the authenticated
 * `persist:gcp-console` partition (covers both address-bar loadURL() and server redirects).
 */
function guardGcpConsoleSession(ses: Electron.Session): void {
  if (gcpSessionGuarded.has(ses)) return
  gcpSessionGuarded.add(ses)
  ses.webRequest.onBeforeRequest({ urls: ['*://*/*'], types: ['mainFrame'] }, (details, callback) => {
    if (isAllowedGcpConsoleSessionUrl(details.url)) {
      callback({})
      return
    }
    if (isSafeHttpUrl(details.url)) {
      void shell.openExternal(details.url)
    }
    callback({ cancel: true })
  })
}

function proxyConfig(s: Settings): Electron.ProxyConfig {
  const p = s.proxy
  if (!s.browserUseProxy || p.type === 'none') return { mode: 'direct' }
  const scheme = p.type === 'socks5' ? 'socks5' : 'http'
  return {
    proxyRules: `${scheme}://${p.host}:${p.port}`,
    // never route local tunnels through the proxy (NO_PROXY=localhost,127.0.0.1,::1,.local)
    proxyBypassRules: '<local>;localhost;127.0.0.1;::1;*.local'
  }
}

async function applyProxy(ses: Electron.Session, force = false): Promise<void> {
  hardenSessionPermissions(ses)
  if (proxiedSessions.has(ses) && !force) return
  proxiedSessions.add(ses)
  await ses.setProxy(proxyConfig(store.settings))
  if (force) {
    // N6: Drop pooled sockets after proxy change so existing connections don't stay on old route
    await ses.closeAllConnections().catch(() => {})
  }
}

const knownPartitions = new Set<string>()

async function preparePartitionSession(partition: string): Promise<void> {
  if (!partition) return
  knownPartitions.add(partition)
  const ses = session.fromPartition(partition)
  if (partition === GCP_CONSOLE_PARTITION) guardGcpConsoleSession(ses)
  await applyProxy(ses)
}

function allowPopupForWebContents(wcId: number): boolean {
  const now = Date.now()
  const recent = (popupWindowTimestamps.get(wcId) || []).filter((ts) => now - ts < 10_000)
  if (recent.length >= 5) return false
  recent.push(now)
  popupWindowTimestamps.set(wcId, recent)
  return true
}

app.on('web-contents-created', (_e, contents: WebContents) => {
  contents.on('will-attach-webview', (ev, webPreferences, params) => {
    delete webPreferences.preload
    webPreferences.nodeIntegration = false
    webPreferences.contextIsolation = true
    webPreferences.sandbox = true
    if (!params.src || !isSafeHttpUrl(params.src)) {
      ev.preventDefault()
      return
    }
    if (params.partition === GCP_CONSOLE_PARTITION && !isAllowedGcpConsoleSessionUrl(params.src)) {
      ev.preventDefault()
      return
    }
    if (params.partition) {
      knownPartitions.add(params.partition)
      const ses = session.fromPartition(params.partition)
      if (params.partition === GCP_CONSOLE_PARTITION) guardGcpConsoleSession(ses)
      void applyProxy(ses)
    }
  })
  if (contents.getType() === 'webview') {
    const isGcpConsole = contents.session === session.fromPartition(GCP_CONSOLE_PARTITION)
    if (isGcpConsole) {
      webviewPartitionByWcId.set(contents.id, GCP_CONSOLE_PARTITION)
      guardGcpConsoleSession(contents.session)
    }
    void applyProxy(contents.session)
    contents.once('destroyed', () => {
      webviewPartitionByWcId.delete(contents.id)
      popupWindowTimestamps.delete(contents.id)
    })
    contents.on('will-navigate', (ev, url) => {
      if (!isSafeHttpUrl(url)) {
        ev.preventDefault()
        return
      }
      if (isGcpConsole && !isAllowedGcpConsoleSessionUrl(url)) {
        ev.preventDefault()
        void shell.openExternal(url)
      }
    })
    contents.on('will-redirect', (ev, url) => {
      if (!isSafeHttpUrl(url)) {
        ev.preventDefault()
        return
      }
      if (isGcpConsole && !isAllowedGcpConsoleSessionUrl(url)) {
        ev.preventDefault()
        void shell.openExternal(url)
      }
    })
    contents.setWindowOpenHandler(({ url }) => {
      if (isSafeHttpUrl(url) && allowPopupForWebContents(contents.id)) {
        if (isGcpConsole && !isAllowedGcpConsoleSessionUrl(url)) {
          void shell.openExternal(url)
        } else {
          send('webview:new-window', { webContentsId: contents.id, url })
        }
      }
      return { action: 'deny' }
    })
    // Forward whitelisted global app shortcuts even when keyboard focus is inside a <webview>
    contents.on('before-input-event', (event, input) => {
      if (input.type !== 'keyDown' || !input.control || input.alt || input.meta) return
      const key = input.key.toLowerCase()
      if (input.shift && key === 'p') {
        event.preventDefault()
        send('app:shortcut', { action: 'command-palette' })
      } else if (input.shift && key === 'b') {
        event.preventDefault()
        send('app:shortcut', { action: 'toggle-sidebar' })
      } else if (input.key === 'Tab') {
        event.preventDefault()
        send('app:shortcut', { action: input.shift ? 'tab-prev' : 'tab-next' })
      } else if (!input.shift && /^[1-9]$/.test(input.key)) {
        event.preventDefault()
        send('app:shortcut', { action: 'goto-index', index: Number(input.key) - 1 })
      } else if (!input.shift && key === 'w') {
        event.preventDefault()
        send('app:shortcut', { action: 'close-tab' })
      }
    })
  }
})

app.on('certificate-error', (event, _wc, url, _err, _cert, callback) => {
  try {
    const u = new URL(url)
    if (manager.trustedOrigins.has(`${u.hostname}:${u.port || (u.protocol === 'https:' ? '443' : '80')}`)) {
      event.preventDefault()
      callback(true)
      return
    }
  } catch {
    /* ignore */
  }
  callback(false)
})

// ---------- IPC ----------

const STAGED_SA_PREFIX = '__STAGED_SA__:'
const stagedServiceAccounts = new Map<string, string>()

/** #6: Shared settings side-effect applier used by both settings:save and settings:importConfig. */
async function applySettingsSideEffects(old: Settings, next: Settings): Promise<void> {
  if (old.launchAtLogin !== next.launchAtLogin || old.startMinimized !== next.startMinimized) {
    try {
      app.setLoginItemSettings({
        openAtLogin: Boolean(next.launchAtLogin),
        path: resolveLoginItemPath(process.execPath, process.env.PORTABLE_EXECUTABLE_FILE),
        args: next.startMinimized ? ['--minimized'] : []
      })
    } catch (err) {
      console.warn('[settings] setLoginItemSettings failed:', (err as Error).message)
    }
  }
  const proxyOrBrowserChanged =
    JSON.stringify(old.proxy) !== JSON.stringify(next.proxy) || old.browserUseProxy !== next.browserUseProxy
  if (proxyOrBrowserChanged) {
    for (const p of knownPartitions) await applyProxy(session.fromPartition(p), true)
  }
  const networkChanged =
    JSON.stringify(old.proxy) !== JSON.stringify(next.proxy) || old.allowDirectFallback !== next.allowDirectFallback
  const intervalsChanged =
    old.metricsIntervalMs !== next.metricsIntervalMs || old.servicesIntervalMs !== next.servicesIntervalMs
  if (networkChanged) {
    terminalManager.invalidateAll()
    manager.restartAll()
  } else if (intervalsChanged) {
    manager.rescheduleAllPolling()
  }
}

function registerIpc(): void {
  ipcMain.handle('app:snapshot', (): AppSnapshot => ({
    vms: store.redactedVms,
    settings: store.settings,
    statuses: manager.statuses(),
    infos: manager.infos(),
    services: manager.servicesAll(),
    cloudBillingAccounts: store.redactedCloudBillingAccounts,
    cloudBillingSummaries: store.cloudBillingSummaries,
    budgetAlerts: cloudBillingManager.getAlerts(),
    configWarnings: [...store.configWarnings]
  }))

  // N6: Pre-configure partition proxy & session guards BEFORE mounting <webview>
  ipcMain.handle('webview:preparePartition', async (_e, partition: string) => {
    if (typeof partition === 'string' && partition.startsWith('persist:')) {
      await preparePartitionSession(partition)
    }
  })

  ipcMain.handle('cloudBilling:save', async (_e, acc: CloudBillingAccount) => {
    const incoming: CloudBillingAccount = { ...acc }
    let consumedToken: string | null = null
    if (incoming.gcpServiceAccountJson?.startsWith(STAGED_SA_PREFIX)) {
      consumedToken = incoming.gcpServiceAccountJson
      const realJson = stagedServiceAccounts.get(consumedToken)
      if (!realJson) {
        throw new Error('已选择的服务账号临时句柄已过期，请重新点击「选择 JSON 文件…」')
      }
      incoming.gcpServiceAccountJson = realJson
    }
    const res = await cloudBillingManager.saveAccount(incoming)
    if (consumedToken) stagedServiceAccounts.delete(consumedToken)
    updateTrayMenu()
    return { account: redactCloudBillingAccount(res.account), summary: res.summary, refreshed: res.refreshed }
  })

  ipcMain.handle('cloudBilling:delete', (_e, id: string) => {
    cloudBillingManager.deleteAccount(id)
    updateTrayMenu()
  })

  ipcMain.handle('cloudBilling:refresh', async (_e, id: string) => {
    const summary = await cloudBillingManager.refreshAccount(id)
    updateTrayMenu()
    return summary
  })

  ipcMain.handle('cloudBilling:refreshAll', async () => {
    const all = await cloudBillingManager.refreshAll()
    updateTrayMenu()
    return all
  })

  ipcMain.handle(
    'cloudBilling:syncGcpConsole',
    async (_e, payload: { accountId?: string; billingAccountId?: string; grants: CreditGrant[]; currency?: string }) => {
      const res = await cloudBillingManager.syncGcpConsoleCredits(payload)
      updateTrayMenu()
      return { account: redactCloudBillingAccount(res.account), summary: res.summary }
    }
  )

  ipcMain.handle('dialog:pickJson', async (): Promise<PickedServiceAccountInfo | null> => {
    const r = await dialog.showOpenDialog(win!, {
      title: '选择 GCP 服务账号密钥 JSON 文件',
      filters: [{ name: 'JSON Key', extensions: ['json'] }],
      properties: ['openFile']
    })
    if (r.canceled || !r.filePaths[0]) return null
    const content = readFileSync(r.filePaths[0], 'utf8')
    const sa = parseServiceAccount(content)
    const stagedToken = STAGED_SA_PREFIX + randomUUID()
    stagedServiceAccounts.set(stagedToken, content)
    if (stagedServiceAccounts.size > 5) {
      const oldest = stagedServiceAccounts.keys().next().value
      if (oldest) stagedServiceAccounts.delete(oldest)
    }
    return {
      path: r.filePaths[0],
      stagedToken,
      clientEmail: sa.client_email,
      projectId: sa.project_id
    }
  })

  ipcMain.handle('vm:save', (_e, vm: VmConfig) => {
    if (!vm.id) vm.id = randomUUID()
    const prev = store.getVm(vm.id) ? { ...store.getVm(vm.id)! } : undefined
    const redacted = manager.saveVm(vm)
    const next = store.getVm(redacted.id)
    // #1: Mark interactive SSH pool stale whenever SSH endpoint/credentials/fingerprint changed
    if (
      prev &&
      next &&
      (['host', 'port', 'username', 'authType', 'privateKeyPath', 'passphrase', 'password', 'hostFingerprint', 'kind'] as const).some(
        (k) => prev[k] !== next[k]
      )
    ) {
      terminalManager.invalidateVm(redacted.id)
    }
    updateTrayMenu()
    return redacted
  })
  ipcMain.handle('vm:delete', (_e, id: string) => {
    terminalManager.closeAllForVm(id)
    manager.deleteVm(id)
    updateTrayMenu()
  })
  ipcMain.handle('vm:reconnect', (_e, id: string) => manager.reconnect(id))
  ipcMain.handle('vm:top', (_e, id: string) => manager.top(id))
  ipcMain.handle('vm:install', async (_e, id: string) => {
    try {
      await manager.installAgent(id, (line) => send('install:log', { vmId: id, line }))
      send('install:log', { vmId: id, line: '✓ 完成', done: true, ok: true })
      return true
    } catch (err) {
      send('install:log', { vmId: id, line: '✗ ' + (err as Error).message, done: true, ok: false })
      return false
    }
  })

  ipcMain.handle('svc:open', async (_e, vmId: string, svcId: string) => {
    const res = await manager.openService(vmId, svcId)
    // N6: Pre-configure partition proxy before the renderer mounts <webview>
    await preparePartitionSession(res.partition)
    return res
  })
  ipcMain.handle('svc:logs', (_e, vmId: string, svcId: string, lines?: number) => manager.logs(vmId, svcId, lines))
  ipcMain.handle('svc:action', (_e, vmId: string, svcId: string, action: 'start' | 'stop' | 'restart') =>
    manager.action(vmId, svcId, action)
  )
  ipcMain.handle('svc:override', (_e, vmId: string, svcId: string, ov: ServiceOverride | null) => {
    const vm = store.getVm(vmId)
    if (!vm) throw new Error('VM 不存在')
    const overrides = { ...(vm.serviceOverrides || {}) }
    if (ov) overrides[svcId] = ov
    else delete overrides[svcId]
    const updated = store.patchVm(vmId, { serviceOverrides: overrides })!
    manager.rt(vmId).vm = updated
    const redacted = redactVm(updated)
    send('vm:config', redacted)
    return redacted
  })

  ipcMain.handle('settings:save', async (_e, s: Settings) => {
    const old = store.settings
    const cleaned = store.setSettings(s)
    await applySettingsSideEffects(old, cleaned)
    return cleaned
  })

  ipcMain.handle('settings:testNotify', () => {
    return notificationHub.sendTestNotification()
  })

  ipcMain.handle('settings:securityInfo', (): SecurityStatusInfo => ({
    encryptionSecure: isEncryptionSecure(),
    storageBackend: getStorageBackendName(),
    configDir: store.configDir,
    configFile: store.configFile,
    appVersion: app.getVersion(),
    agentVersion: EXPECTED_AGENT_VERSION,
    electronVersion: process.versions.electron || '',
    nodeVersion: process.versions.node || ''
  }))

  ipcMain.handle('settings:openConfigDir', async () => {
    await shell.openPath(store.configDir)
  })

  ipcMain.handle('settings:resetHostKey', (_e, vmId: string) => {
    const updated = store.patchVm(vmId, { hostFingerprint: undefined })
    if (!updated) throw new Error('VM 不存在')
    try {
      manager.rt(vmId).vm = updated
    } catch {
      /* runtime may not exist yet */
    }
    // #1: Invalidate cached interactive SSH pool so next terminal re-verifies host key
    terminalManager.invalidateVm(vmId)
    const redacted = redactVm(updated)
    send('vm:config', redacted)
    return redacted
  })

  ipcMain.handle('settings:exportConfig', async (): Promise<ExportImportResult> => {
    const dateTag = new Date().toISOString().slice(0, 10)
    const r = await dialog.showSaveDialog(win!, {
      title: '导出脱敏配置（不含任何密码与密钥）',
      defaultPath: `vmmon-config-redacted-${dateTag}.json`,
      filters: [{ name: 'JSON 配置文件', extensions: ['json'] }]
    })
    if (r.canceled || !r.filePath) return { ok: false, canceled: true }
    const bundle = buildRedactedExportBundle(
      store.settings,
      store.vms,
      store.cloudBillingAccounts,
      app.getVersion()
    )
    writeFileSync(r.filePath, JSON.stringify(bundle, null, 2), 'utf8')
    return {
      ok: true,
      path: r.filePath,
      vmCount: bundle.vms.length,
      billingCount: bundle.cloudBillingAccounts.length
    }
  })

  ipcMain.handle('settings:importConfig', async (): Promise<ExportImportResult> => {
    const r = await dialog.showOpenDialog(win!, {
      title: '导入脱敏配置文件',
      filters: [{ name: 'JSON 配置文件', extensions: ['json'] }],
      properties: ['openFile']
    })
    if (r.canceled || !r.filePaths[0]) return { ok: false, canceled: true }
    const raw = readFileSync(r.filePaths[0], 'utf8')
    const bundle = parseImportBundle(raw)

    if (bundle.settings) {
      const oldSettings = store.settings
      const mergedSettings = store.setSettings(bundle.settings)
      await applySettingsSideEffects(oldSettings, mergedSettings)
    }

    for (const vm of bundle.vms) {
      const prev = store.getVm(vm.id) ? { ...store.getVm(vm.id)! } : undefined
      manager.saveVm(vm)
      const next = store.getVm(vm.id)
      if (
        prev &&
        next &&
        (['host', 'port', 'username', 'authType', 'privateKeyPath', 'hostFingerprint', 'kind'] as const).some(
          (k) => prev[k] !== next[k]
        )
      ) {
        terminalManager.invalidateVm(vm.id)
      }
    }
    cloudBillingManager.importAccounts(bundle.cloudBillingAccounts)
    updateTrayMenu()
    return {
      ok: true,
      path: r.filePaths[0],
      vmCount: bundle.vms.length,
      billingCount: bundle.cloudBillingAccounts.length
    }
  })

  ipcMain.handle('app:checkUpdate', async (): Promise<UpdateCheckResult> => {
    const currentVersion = app.getVersion()
    const res = await httpsWithFallback('https://api.github.com/repos/MulKind/vmmon/releases/latest', {
      method: 'GET',
      headers: {
        Accept: 'application/vnd.github+json',
        'User-Agent': `VMMon/${currentVersion}`
      },
      timeoutMs: 15000
    })
    if (res.status < 200 || res.status >= 300 || !res.json || typeof res.json !== 'object') {
      throw new Error(`检查更新失败（GitHub API HTTP ${res.status}）`)
    }
    const rel = res.json as {
      tag_name?: string
      html_url?: string
      published_at?: string
      body?: string
    }
    const latestVersion = (rel.tag_name || '').replace(/^v/i, '').trim() || currentVersion
    const hasUpdate = compareSemver(latestVersion, currentVersion) > 0
    return {
      currentVersion,
      latestVersion,
      hasUpdate,
      releaseUrl:
        rel.html_url && isSafeHttpUrl(rel.html_url)
          ? rel.html_url
          : 'https://github.com/MulKind/vmmon/releases',
      publishedAt: rel.published_at,
      notes: rel.body ? rel.body.slice(0, 600) : undefined
    }
  })

  ipcMain.handle('dialog:pickKey', async () => {
    const r = await dialog.showOpenDialog(win!, {
      title: '选择 SSH 私钥',
      defaultPath: join(app.getPath('home'), '.ssh'),
      properties: ['openFile', 'showHiddenFiles']
    })
    return r.canceled ? null : r.filePaths[0]
  })

  ipcMain.handle('key:generate', (_e, username: string): GeneratedKey => {
    const dir = join(app.getPath('userData'), 'keys')
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true })
    const safeComment = (username || 'user').replace(/[\r\n\0]/g, '').trim()
    const base = join(dir, buildSafeKeyFilename(safeComment))
    const kp = sshUtils.generateKeyPairSync('ed25519', { comment: safeComment })
    writeFileSync(base, kp.private, { flag: 'wx', mode: 0o600 })
    writeFileSync(base + '.pub', kp.public + '\n', { flag: 'wx' })
    return { privateKeyPath: base, publicKey: kp.public.trim() }
  })

  ipcMain.handle('shell:open', (_e, url: string) => {
    if (isSafeHttpUrl(url)) return shell.openExternal(url)
    return undefined
  })

  // ---------- Interactive SSH Terminal & Native Clipboard IPC ----------
  ipcMain.handle('term:open', (e, vmId: string, opts?: TermOpenOptions) =>
    terminalManager.open(vmId, e.sender.id, opts)
  )
  ipcMain.handle('term:close', (e, termId: string) => terminalManager.close(termId, e.sender.id))
  ipcMain.on('term:input', (e, termId: string, data: string) => terminalManager.write(termId, e.sender.id, data))
  ipcMain.on('term:resize', (e, termId: string, cols: number, rows: number) =>
    terminalManager.resize(termId, e.sender.id, cols, rows)
  )
  ipcMain.on('term:ack', (e, termId: string, bytes: number) => terminalManager.ack(termId, e.sender.id, bytes))

  ipcMain.handle('clipboard:read', () => clipboard.readText())
  ipcMain.handle('clipboard:write', (_e, text: string) => {
    if (typeof text === 'string') clipboard.writeText(text)
  })

  terminalManager.on('data', (ownerId: number, termId: string, chunk: Uint8Array) => {
    if (win && !win.isDestroyed() && win.webContents.id === ownerId) {
      win.webContents.send('term:data', termId, chunk)
    }
  })
  terminalManager.on('exit', (ownerId: number, payload: unknown) => {
    if (win && !win.isDestroyed() && win.webContents.id === ownerId) {
      win.webContents.send('term:exit', payload)
    }
  })
  terminalManager.on('vm-updated', (vm: VmConfig) => {
    // N4: Immediately sync updated VM record (e.g. TOFU hostFingerprint) into VmManager runtime
    const latest = store.getVm(vm.id)
    if (latest) {
      try {
        manager.rt(vm.id).vm = latest
      } catch {
        /* runtime may not exist */
      }
    }
    send('vm:config', vm)
  })

  manager.on('status', (s) => {
    send('vm:status', s)
    updateTrayMenu()
  })
  manager.on('vm-updated', (vm) => send('vm:config', vm))
  manager.on('reset', (id: string) => send('vm:reset', id))
  manager.on('info', (id, info) => send('vm:info', id, info))
  manager.on('metrics', (id, m) => send('vm:metrics', id, m))
  manager.on('services', (id, list) => send('vm:services', id, list))
  cloudBillingManager.on('updated', (accountId, summary) => {
    send('cloudBilling:updated', accountId, summary)
    updateTrayMenu()
  })
  cloudBillingManager.on('deleted', (accountId) => {
    send('cloudBilling:deleted', accountId)
    updateTrayMenu()
  })
  cloudBillingManager.on('alerts', (alerts) => {
    send('billing:alerts', alerts)
    updateTrayMenu()
  })
  notificationHub.setClickHandler((ev) => {
    showMainWindow()
    if (ev.source === 'billing') send('nav:billing')
  })
}

// Prevent Electron's default blocking native modal ("A JavaScript error occurred in the main process")
// from popping up on transient network/socket/SSH errors; log cleanly instead.
process.on('uncaughtException', (err) => {
  console.error('[main] uncaughtException:', err?.message || err)
})
process.on('unhandledRejection', (reason) => {
  console.error('[main] unhandledRejection:', reason)
})

const gotLock = app.requestSingleInstanceLock()
if (!gotLock) {
  app.quit()
} else {
  app.on('second-instance', () => {
    showMainWindow()
  })

  app.on('before-quit', () => {
    isQuitting = true
    terminalManager.closeAll()
  })

  if (process.platform === 'win32') {
    app.setAppUserModelId('com.klind.vmmon')
  }

  app.whenReady().then(() => {
    Menu.setApplicationMenu(null)
    hardenSessionPermissions(session.defaultSession)
    store.load()
    notificationHub.loadCooldowns(store.alertCooldowns)
    notificationHub.setCooldownPersistence((entries) => store.setAlertCooldowns(entries))
    try {
      syncWindowsStartupLoginItem({
        platform: process.platform,
        isPackaged: app.isPackaged,
        appName: app.getName(),
        execPath: process.execPath,
        portableExecPath: process.env.PORTABLE_EXECUTABLE_FILE,
        settings: store.settings,
        getLoginItemSettings: (q) => app.getLoginItemSettings(q),
        setLoginItemSettings: (s) => app.setLoginItemSettings(s)
      })
    } catch (err) {
      console.warn('[settings] startup login item sync failed:', (err as Error).message)
    }
    notificationHub.setConfigProvider(() => ({
      enabled: store.settings.notificationsEnabled !== false,
      defaultCooldownMs: Math.max(1, store.settings.alertCooldownMinutes ?? 30) * 60_000
    }))
    registerIpc()
    const startHidden = process.argv.includes('--minimized') || Boolean(store.settings.startMinimized)
    createWindow(startHidden)
    manager.init()
    cloudBillingManager.init()
    app.on('activate', () => {
      showMainWindow()
    })
  })

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin' && (isQuitting || store.settings.closeToTray === false)) {
      app.quit()
    }
  })
}
