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

/**
 * Shared notification hub for budget alerts and future VM/service monitoring alerts.
 * Currently dispatches Electron OS desktop notifications and broadcasts events to renderer banners.
 */
export class NotificationHub extends EventEmitter {
  private lastSent = new Map<string, number>()
  private onClickHandler: ((ev: NotifyEvent) => void) | null = null

  setClickHandler(cb: (ev: NotifyEvent) => void): void {
    this.onClickHandler = cb
  }

  notify(ev: NotifyEvent): boolean {
    const now = Date.now()
    const cooldown = ev.cooldownMs ?? 6 * 3600_000
    const prev = this.lastSent.get(ev.key)
    if (prev && now - prev < cooldown) {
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

  clearCooldown(keyPrefix?: string): void {
    if (!keyPrefix) {
      this.lastSent.clear()
      return
    }
    for (const k of [...this.lastSent.keys()]) {
      if (k.startsWith(keyPrefix)) this.lastSent.delete(k)
    }
  }
}

export const notificationHub = new NotificationHub()
