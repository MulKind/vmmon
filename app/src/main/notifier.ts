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

/**
 * Shared notification hub for budget alerts and VM/service monitoring alerts.
 * Dispatches Electron OS desktop notifications with cooldown deduplication.
 */
export class NotificationHub extends EventEmitter {
  private lastSent = new Map<string, number>()
  private onClickHandler: ((ev: NotifyEvent) => void) | null = null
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
    if (!keyPrefix) {
      this.lastSent.clear()
      return
    }
    for (const k of [...this.lastSent.keys()]) {
      if (k.startsWith(keyPrefix)) this.lastSent.delete(k)
    }
  }

  /** D4: Remove cooldown for one exact alert key without prefix matching. */
  clearCooldownKey(key: string): void {
    this.lastSent.delete(key)
  }
}

export const notificationHub = new NotificationHub()
