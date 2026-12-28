import { EventEmitter } from 'events'
import { Notification } from 'electron'

export interface NotifyEvent {
  /** Deduplication key (e.g. billing:<accountId>:<month>:budget-over) */
  key: string
  level: 'info' | 'warn' | 'critical'
  source: 'billing' | 'vm' | 'service'
  title: string
  body: string
  /** Cooldown window in ms before the same key can fire another OS notification (default 6 hours) */
  cooldownMs?: number
}

export interface NotifierConfig {
  enabled: boolean
  defaultCooldownMs: number
}

export const COOLDOWN_RETENTION_MS = 24 * 3600_000

/** Drop alert cooldown timestamps older than 24 hours (or invalid). */
export function pruneAlertCooldowns(
  entries: Record<string, number> | null | undefined,
  now = Date.now()
): Record<string, number> {
  const out: Record<string, number> = {}
  if (!entries || typeof entries !== 'object') return out
  for (const [k, v] of Object.entries(entries)) {
    if (typeof k === 'string' && k && typeof v === 'number' && Number.isFinite(v) && v > 0) {
      if (now - v < COOLDOWN_RETENTION_MS) {
        out[k] = v
      }
    }
  }
  return out
}

/**
 * Shared notification hub for budget alerts and VM/service monitoring alerts.
 * Dispatches Electron OS desktop notifications with cooldown deduplication.
 */
export class NotificationHub extends EventEmitter {
  private lastSent = new Map<string, number>()
  private onClickHandler: ((ev: NotifyEvent) => void) | null = null
  private persistCooldowns: ((map: Record<string, number>) => void) | null = null
  private configProvider: () => NotifierConfig = () => ({
    enabled: true,
    defaultCooldownMs: 30 * 60_000
  })

  setConfigProvider(fn: () => NotifierConfig): void {
    this.configProvider = fn
  }

  setClickHandler(cb: (ev: NotifyEvent) => void): void {
    this.onClickHandler = cb
  }

  /** E6: Hook for persisting active cooldown timestamps into config storage. */
  setCooldownPersistence(fn: ((map: Record<string, number>) => void) | null): void {
    this.persistCooldowns = fn
  }

  /** E6: Restore persisted cooldown timestamps on startup, dropping entries older than 24 h. */
  loadCooldowns(entries: Record<string, number> | null | undefined, now = Date.now()): void {
    this.lastSent.clear()
    const pruned = pruneAlertCooldowns(entries, now)
    for (const [k, v] of Object.entries(pruned)) {
      this.lastSent.set(k, v)
    }
  }

  /** E6: Export current cooldown timestamps with entries older than 24 h removed. */
  exportCooldowns(now = Date.now()): Record<string, number> {
    const out: Record<string, number> = {}
    for (const [k, v] of this.lastSent.entries()) {
      if (k === 'vmmon:test') continue
      if (Number.isFinite(v) && v > 0 && now - v < COOLDOWN_RETENTION_MS) {
        out[k] = v
      } else {
        this.lastSent.delete(k)
      }
    }
    return out
  }

  private persist(now = Date.now()): void {
    if (!this.persistCooldowns) return
    try {
      this.persistCooldowns(this.exportCooldowns(now))
    } catch (e) {
      console.warn('[notifier] failed to persist alert cooldowns:', (e as Error).message)
    }
  }

  notify(ev: NotifyEvent, opts?: { force?: boolean; now?: number }): boolean {
    const cfg = this.configProvider()
    if (!opts?.force && !cfg.enabled) {
      return false
    }
    const now = opts?.now ?? Date.now()
    const cooldown = ev.cooldownMs ?? cfg.defaultCooldownMs ?? 30 * 60_000
    const prev = this.lastSent.get(ev.key)
    if (!opts?.force && prev && now - prev < cooldown) {
      return false
    }
    this.lastSent.set(ev.key, now)
    if (ev.key !== 'vmmon:test') this.persist(now)
    this.emit('notify', ev)

    try {
      if (Notification.isSupported()) {
        const n = new Notification({
          title: ev.title,
          body: ev.body,
          urgency: ev.level === 'critical' ? 'critical' : 'normal'
        })
        n.on('click', () => {
          this.onClickHandler?.(ev)
        })
        n.show()
      }
    } catch (e) {
      console.warn('[notifier] desktop notification failed:', (e as Error).message)
    }
    return true
  }

  sendTestNotification(): boolean {
    return this.notify(
      {
        key: 'vmmon:test',
        level: 'info',
        source: 'vm',
        title: 'VMMon 测试通知',
        body: '系统桌面通知正常！主机异常与多云账单告警将通过此通道送达。'
      },
      { force: true }
    )
  }

  clearCooldown(keyPrefix?: string): void {
    let changed = false
    if (!keyPrefix) {
      changed = this.lastSent.size > 0
      this.lastSent.clear()
    } else {
      for (const k of [...this.lastSent.keys()]) {
        if (k.startsWith(keyPrefix)) {
          this.lastSent.delete(k)
          changed = true
        }
      }
    }
    if (changed) this.persist()
  }

  /** D4: Remove cooldown for one exact alert key without prefix matching. */
  clearCooldownKey(key: string): void {
    if (this.lastSent.delete(key)) {
      this.persist()
    }
  }
}

export const notificationHub = new NotificationHub()
