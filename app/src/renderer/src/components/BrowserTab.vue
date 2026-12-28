<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import type { CreditGrant } from '@shared/types'
import type { Tab } from '../store'
import { state, openVm, openBilling, isAllowedGcpSessionUrl, reviveTunnelUrl, errMsg, toast } from '../store'
import ServicePanel from './ServicePanel.vue'
import Icon from './Icon.vue'

const props = defineProps<{ tab: Tab; active: boolean }>()

interface WebviewEl extends HTMLElement {
  src: string
  canGoBack(): boolean
  canGoForward(): boolean
  goBack(): void
  goForward(): void
  reload(): void
  loadURL(url: string): Promise<void>
  getURL(): string
  getTitle(): string
  getWebContentsId(): number
  openDevTools(): void
  executeJavaScript<T = unknown>(code: string): Promise<T>
}

const wv = ref<WebviewEl>()
const addr = ref(props.tab.url)
const loading = ref(true)
const canBack = ref(false)
const canFwd = ref(false)
const errText = ref('')
const showSide = ref(true)
const showMore = ref(false)
const syncingCredits = ref(false)

function closeMoreOnClick(): void {
  if (showMore.value) showMore.value = false
}

const isGcpBillingPage = computed(() => /^https:\/\/console\.cloud\.google\.com\/billing/i.test(addr.value))
const isTunnelAddr = computed(() => {
  try {
    const u = new URL(addr.value)
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return false
    return u.hostname === '127.0.0.1' || u.hostname === 'localhost' || u.hostname === '[::1]'
  } catch {
    return false
  }
})

function localTodayIso(): string {
  const d = new Date()
  const y = d.getFullYear()
  const m = String(d.getMonth() + 1).padStart(2, '0')
  const day = String(d.getDate()).padStart(2, '0')
  return `${y}-${m}-${day}`
}

function extractGcpBillingIdFromUrl(url: string): string | undefined {
  const m = /\/billing\/([0-9A-F]{6}-[0-9A-F]{6}-[0-9A-F]{6})(?:\/|\?|$)/i.exec(url)
  return m ? m[1].toUpperCase() : undefined
}

async function syncGcpCredits(): Promise<void> {
  const el = wv.value
  if (!el) return
  const curUrl = el.getURL() || addr.value
  if (!/^https:\/\/console\.cloud\.google\.com\/billing/i.test(curUrl)) {
    toast('请先登录并停留在 Google Cloud 结算页面后再点击同步', 'error')
    return
  }
  const urlBillingId = extractGcpBillingIdFromUrl(curUrl)
  if (!/\/credits(\b|\/|\?|$)/i.test(curUrl)) {
    // #7: Read configured GCP billing account ID from multi-cloud state instead of legacy billingConfig
    const gcpAccounts = state.cloudBillingAccounts.filter((a) => a.provider === 'gcp')
    const fallbackAcctId =
      gcpAccounts.length === 1
        ? gcpAccounts[0].gcpBillingAccountId || state.cloudBillingSummaries[gcpAccounts[0].id]?.account?.billingAccountId
        : undefined
    const acctId = urlBillingId || fallbackAcctId
    if (acctId && !acctId.includes('DEMO')) {
      void el.loadURL(`https://console.cloud.google.com/billing/${acctId}/credits`)
      toast('已为你跳转到「赠金 (Credits)」明细页，等页面加载完毕后再点一次即可同步', 'info')
    } else {
      toast('请先在左侧菜单点击进入目标结算账户的「赠金 (Credits)」页面后再点同步', 'info')
    }
    return
  }

  syncingCredits.value = true
  try {
    interface ParsedPage {
      status: 'pending' | 'wrong_origin' | 'empty' | 'success'
      currency: string
      expiredCount: number
      grants: { name: string; remaining: number; expiresAt?: string }[]
    }

    const parsed = await el.executeJavaScript<ParsedPage>(`(() => {
      if (location.origin !== 'https://console.cloud.google.com' || !/\\/credits(\\b|\\/|\\?|$)/i.test(location.pathname)) {
        return { status: 'wrong_origin', currency: '', expiredCount: 0, grants: [] };
      }
      const bodyText = (document.body?.innerText || '').trim();
      if (!bodyText || bodyText.length < 30) {
        return { status: 'pending', currency: '', expiredCount: 0, grants: [] };
      }

      const noCredRe = /没有赠金|没有任何赠金|目前没有赠金|找不到.*赠金|无可用赠金|no credits|don't have any credits|no promotional credits/i;
      const inactiveRe = /已过期|已用完|已用尽|已耗尽|已失效|已取消|不可用|expired|exhausted|depleted|canceled|cancelled|inactive/i;

      // N5: Accurate currency detection (avoid mapping A$/C$/S$ to USD) and European/US decimal parsing
      function parseMoney(s) {
        if (!s) return null;
        let cur = '';
        if (/HK\\$|HKD/i.test(s)) cur = 'HKD';
        else if (/NT\\$|TWD/i.test(s)) cur = 'TWD';
        else if (/AU\\$|A\\$|AUD/i.test(s)) cur = 'AUD';
        else if (/CA\\$|C\\$|CAD/i.test(s)) cur = 'CAD';
        else if (/SG\\$|S\\$|SGD/i.test(s)) cur = 'SGD';
        else if (/CN¥|CNY|RMB/i.test(s)) cur = 'CNY';
        else if (/JP¥|JPY/i.test(s)) cur = 'JPY';
        else if (/€|EUR/i.test(s)) cur = 'EUR';
        else if (/£|GBP/i.test(s)) cur = 'GBP';
        else if (/US\\$|USD/i.test(s) || /(?:^|[\\s(-])\\$(?=\\s*\\d)/.test(s)) cur = 'USD';

        const numMatch = s.match(/-?\\d[\\d.,\\s]*\\d|-?\\d/);
        if (!numMatch) return null;
        let raw = numMatch[0].replace(/\\s+/g, '');
        const lastComma = raw.lastIndexOf(',');
        const lastDot = raw.lastIndexOf('.');
        if (lastComma > lastDot && raw.length - lastComma - 1 <= 2) {
          // European decimal comma (e.g. 1.234,56 -> 1234.56)
          raw = raw.replace(/\\./g, '').replace(',', '.');
        } else {
          raw = raw.replace(/,/g, '');
        }
        const amount = parseFloat(raw);
        if (!Number.isFinite(amount)) return null;
        return { amount, cur };
      }

      // N5: Format dates using local calendar Y/M/D so UTC+8 never shifts English dates back by one day
      function parseDate(s) {
        if (!s) return undefined;
        const zh = s.match(/(20\\d{2})\\s*年\\s*(\\d{1,2})\\s*月\\s*(\\d{1,2})/);
        if (zh) return zh[1] + '-' + zh[2].padStart(2, '0') + '-' + zh[3].padStart(2, '0');
        const iso = s.match(/(20\\d{2})[-/](\\d{1,2})[-/](\\d{1,2})/);
        if (iso) return iso[1] + '-' + iso[2].padStart(2, '0') + '-' + iso[3].padStart(2, '0');
        const d = new Date(s);
        if (!isNaN(d.getTime()) && d.getFullYear() >= 2020 && d.getFullYear() <= 2040) {
          const y = d.getFullYear();
          const m = String(d.getMonth() + 1).padStart(2, '0');
          const day = String(d.getDate()).padStart(2, '0');
          return y + '-' + m + '-' + day;
        }
        return undefined;
      }

      let detectedCur = '';
      let expiredCount = 0;
      let matchedGrids = 0;
      const grants = [];

      const grids = Array.from(document.querySelectorAll('table, [role="grid"], [role="table"]'));
      for (const grid of grids) {
        // Avoid double-counting nested table inside [role="grid"]
        if (grid.parentElement && grid.parentElement.closest('table, [role="grid"], [role="table"]')) continue;
        const rows = Array.from(grid.querySelectorAll('tr, [role="row"]'));
        if (rows.length < 2) continue;
        const headerCells = Array.from(rows[0].querySelectorAll('th, td, [role="columnheader"]')).map(c => (c.innerText || '').trim());
        const remIdx = headerCells.findIndex(h => /剩余|余额|可用金|remaining|balance/i.test(h));
        const statusIdx = headerCells.findIndex(h => /状态|status/i.test(h));
        const nameIdx = headerCells.findIndex(h => /赠金|名称|说明|credit|name|description/i.test(h));
        const expIdx = headerCells.findIndex(h => /到期|结束|有效|expir|end date/i.test(h));
        if (remIdx < 0) continue;
        matchedGrids++;

        for (let i = 1; i < rows.length; i++) {
          const cells = Array.from(rows[i].querySelectorAll('td, [role="gridcell"], [role="cell"]')).map(c => (c.innerText || '').trim());
          if (cells.length <= remIdx) continue;
          const statusStr = statusIdx >= 0 && cells[statusIdx] ? cells[statusIdx] : rows[i].innerText || '';
          const money = parseMoney(cells[remIdx]);
          if (money && money.cur && !detectedCur) detectedCur = money.cur;

          if (inactiveRe.test(statusStr) || !money || money.amount <= 0.005) {
            expiredCount++;
            continue;
          }
          const name = (nameIdx >= 0 && cells[nameIdx] ? cells[nameIdx].split('\\n')[0] : 'GCP 赠金').trim();
          const expStr = expIdx >= 0 ? cells[expIdx] : '';
          grants.push({
            name: name || 'GCP 赠金',
            remaining: money.amount,
            expiresAt: parseDate(expStr)
          });
        }
      }

      // N1: Distinguish "table not rendered / unrecognized headers" from "explicitly zero credits"
      if (grants.length > 0) {
        return { status: 'success', currency: detectedCur, expiredCount, grants };
      }
      if (expiredCount > 0 || noCredRe.test(bodyText)) {
        return { status: 'empty', currency: detectedCur, expiredCount, grants: [] };
      }
      if (matchedGrids > 0) {
        return { status: 'empty', currency: detectedCur, expiredCount: 0, grants: [] };
      }
      return { status: 'pending', currency: '', expiredCount: 0, grants: [] };
    })()`)

    const afterUrl = el.getURL() || ''
    const afterBillingId = extractGcpBillingIdFromUrl(afterUrl)
    if (
      parsed.status === 'wrong_origin' ||
      !/\/credits(\b|\/|\?|$)/i.test(afterUrl) ||
      (urlBillingId && afterBillingId && urlBillingId !== afterBillingId)
    ) {
      toast('同步期间页面或结算账户发生了跳转，请停留在目标「赠金 (Credits)」页面后重试', 'error')
      return
    }
    if (parsed.status === 'pending') {
      toast('尚未检测到已加载完成的赠金表格或无赠金提示，为避免误清空历史数据已中止同步，请等待页面完全加载后再试', 'info')
      return
    }

    const todayIso = localTodayIso()
    const grants: CreditGrant[] = parsed.grants.map((g, idx) => ({
      id: `sync-${Date.now()}-${idx}`,
      name: g.name,
      totalAmount: g.remaining,
      expiresAt: g.expiresAt,
      baselineDate: todayIso
    }))

    const res = await window.api.syncGcpConsoleCredits({
      billingAccountId: urlBillingId,
      grants,
      currency: parsed.currency || undefined
    })
    const idx = state.cloudBillingAccounts.findIndex((a) => a.id === res.account.id)
    if (idx >= 0) state.cloudBillingAccounts[idx] = res.account
    else state.cloudBillingAccounts.push(res.account)
    if (res.summary) state.cloudBillingSummaries[res.account.id] = res.summary

    if (grants.length === 0) {
      const detail = parsed.expiredCount > 0 ? `（识别到 ${parsed.expiredCount} 项已过期/已用完赠金）` : ''
      toast(`已同步「${res.account.name}」：当前账户可用赠金为 $0.00${detail}`, 'ok')
    } else {
      const sum = grants.reduce((s, g) => s + g.totalAmount, 0)
      toast(`已同步「${res.account.name}」${grants.length} 项有效赠金，可用余额共 ${res.account.currency} ${sum.toFixed(2)}`, 'ok')
    }
  } catch (e) {
    toast('同步失败: ' + errMsg(e), 'error')
  } finally {
    syncingCredits.value = false
  }
}

function syncNav(): void {
  const el = wv.value
  if (!el) return
  try {
    addr.value = el.getURL() || addr.value
    canBack.value = el.canGoBack()
    canFwd.value = el.canGoForward()
  } catch {
    /* webview not ready yet */
  }
}

function go(): void {
  let u = addr.value.trim()
  if (!u) return
  if (!/^https?:\/\//i.test(u)) u = 'http://' + u
  // #2: Keep persist:gcp-console strictly confined to Google Console/Sign-in domains
  if (props.tab.partition === 'persist:gcp-console' && !isAllowedGcpSessionUrl(u)) {
    void window.api.openExternal(u)
    toast('非 Google 控制台地址已在系统浏览器中打开，以隔离登录态', 'info')
    syncNav()
    return
  }
  errText.value = ''
  void wv.value?.loadURL(u)
}

/** URL of the failed or current page; webview.getURL() is not reliable after a failed load. */
let lastFailedUrl = ''

async function reload(): Promise<void> {
  const el = wv.value
  if (!el) return
  const hadError = Boolean(errText.value)
  const cur = (hadError && lastFailedUrl) || el.getURL() || props.tab.url
  try {
    const next = await reviveTunnelUrl(props.tab, cur)
    errText.value = ''
    if (hadError || next !== cur) await el.loadURL(next).catch(() => {}) // did-fail-load reports the error
    else el.reload()
  } catch (e) {
    toast('重新打开隧道失败: ' + errMsg(e), 'error')
  }
}

/** Open the service again from its saved settings (scheme / port / path may have changed). */
async function reopenFromSettings(): Promise<void> {
  if (!props.tab.svcId) return
  try {
    const r = await window.api.openService(props.tab.vmId, props.tab.svcId)
    errText.value = ''
    await wv.value?.loadURL(r.url).catch(() => {})
  } catch (e) {
    toast('重新打开失败: ' + errMsg(e), 'error')
  }
}

// After an SSH reconnect the old tunnel is gone. Reopen it at once; reload only a page that already failed,
// so a form the user is filling in is not lost.
watch(
  () => (props.tab.vmId ? state.statuses[props.tab.vmId]?.state : undefined),
  (now, prev) => {
    if (now !== 'connected' || prev === 'connected' || !props.tab.tunnelSvcId) return
    if (errText.value) void reload()
    else void reviveTunnelUrl(props.tab, wv.value?.getURL() || props.tab.url).catch(() => {})
  }
)

function openExt(): void {
  void window.api.openExternal(addr.value)
}

onMounted(() => {
  window.addEventListener('click', closeMoreOnClick)
  const el = wv.value
  if (!el) return
  el.addEventListener('did-start-loading', () => {
    loading.value = true
    props.tab.loading = true
    errText.value = ''
  })
  el.addEventListener('did-stop-loading', () => {
    loading.value = false
    props.tab.loading = false
    syncNav()
  })
  el.addEventListener('did-navigate', syncNav)
  el.addEventListener('did-navigate-in-page', syncNav)
  el.addEventListener('dom-ready', () => {
    try {
      props.tab.wcId = el.getWebContentsId()
    } catch {
      /* ignore */
    }
    syncNav()
  })
  el.addEventListener('did-fail-load', (e: Event) => {
    const ev = e as unknown as { errorCode: number; errorDescription: string; isMainFrame: boolean; validatedURL?: string }
    if (ev.errorCode === -3 || !ev.isMainFrame) return // -3 = ERR_ABORTED
    loading.value = false
    props.tab.loading = false
    lastFailedUrl = ev.validatedURL || addr.value
    errText.value = `${ev.errorDescription} (${ev.errorCode})`
  })
})

onBeforeUnmount(() => {
  window.removeEventListener('click', closeMoreOnClick)
})
</script>

<template>
  <div class="btab">
    <div class="nav">
      <div class="nav-left">
        <button class="ghost icon sm" :disabled="!canBack" title="后退" aria-label="后退" @click="wv?.goBack()"><Icon name="arrow-left" :size="14" /></button>
        <button class="ghost icon sm" :disabled="!canFwd" title="前进" aria-label="前进" @click="wv?.goForward()"><Icon name="arrow-right" :size="14" /></button>
        <button class="ghost icon sm" title="刷新" aria-label="刷新" @click="reload">
          <Icon name="refresh" :size="13" :class="{ spin: loading }" />
        </button>
        <button v-if="tab.vmId" class="ghost sm" title="返回该 VM 详情" @click="openVm(tab.vmId)"><Icon name="monitor" :size="13" /> VM</button>
      </div>
      <form class="urlbar" @submit.prevent="go">
        <span class="lock" :title="isTunnelAddr ? '通过 SSH 本地隧道安全转发' : '外部网络地址'">
          <Icon :name="isTunnelAddr ? 'lock' : 'globe'" :size="12" />
        </span>
        <input v-model="addr" class="mono" spellcheck="false" />
      </form>
      <div class="nav-right">
        <button v-if="isGcpBillingPage" class="primary sm" :disabled="syncingCredits" @click="syncGcpCredits">
          <Icon name="download" :size="13" /> {{ syncingCredits ? '正在读取…' : '同步赠金' }}
        </button>
        <button v-if="isGcpBillingPage" class="ghost sm" @click="openBilling"><Icon name="credit-card" :size="13" /> 账单</button>
        <button v-if="tab.svcId" :class="showSide ? 'sm' : 'ghost sm'" @click="showSide = !showSide">
          {{ showSide ? '隐藏侧栏' : '服务侧栏' }}
        </button>
        <div class="more-wrap" @click.stop>
          <button class="ghost icon sm" title="更多操作" aria-label="更多操作" @click="showMore = !showMore">
            <Icon name="more" :size="14" />
          </button>
          <div v-if="showMore" class="more-menu card">
            <button class="mm-item" @click="openExt(); showMore = false">
              <Icon name="external-link" :size="13" /> 在系统浏览器打开
            </button>
            <button class="mm-item" @click="wv?.openDevTools(); showMore = false">
              <Icon name="wrench" :size="13" /> 开发者工具 (DevTools)
            </button>
          </div>
        </div>
      </div>
    </div>

    <div class="stage">
      <div class="wv-wrap">
        <div v-if="loading" class="load-bar" aria-hidden="true" />
        <webview
          ref="wv"
          class="wv"
          :src="tab.url"
          :partition="tab.partition"
          allowpopups
        />
        <div v-if="errText" class="err-overlay">
          <div class="card err-card">
            <h3>页面加载失败</h3>
            <p class="mono muted">{{ errText }}</p>
            <p class="muted" style="font-size: 12.5px">
              请检查该服务在 VM 上是否正常运行、是否使用 HTTPS 协议（可在右侧「设置」中切换 http / https 或修改路径）。
            </p>
            <div class="row" style="justify-content: center">
              <button class="primary" @click="reload">重试</button>
              <button @click="openExt">在外部浏览器尝试</button>
            </div>
          </div>
        </div>
      </div>

      <aside v-if="tab.svcId && showSide" class="side">
        <ServicePanel :active="active" :vm-id="tab.vmId" :svc-id="tab.svcId" compact hide-open @override-saved="reopenFromSettings" />
      </aside>
    </div>
  </div>
</template>

<style scoped>
.btab { display: flex; flex-direction: column; height: 100%; }
.nav { height: 34px; flex: none; display: flex; align-items: center; gap: 8px; padding: 0 10px; background: var(--surface-1); border-bottom: 1px solid var(--border); }
.nav-left, .nav-right { display: flex; align-items: center; gap: 4px; flex: none; }
.urlbar { flex: 1; max-width: 720px; margin: 0 auto; display: flex; align-items: center; background: var(--surface-3); border: 1px solid var(--border); border-radius: var(--radius-md); padding: 0 8px; height: 24px; transition: border-color var(--dur-fast) var(--ease-out), box-shadow var(--dur-fast) var(--ease-out); }
.urlbar:focus-within { border-color: var(--brand); box-shadow: 0 0 0 2px var(--brand-soft); }
.urlbar .lock { display: inline-flex; align-items: center; color: var(--ok); margin-right: 6px; }
.urlbar input { border: 0; background: transparent; padding: 0; font-size: var(--fs-xs); height: 100%; box-shadow: none; }
.urlbar input:focus-visible { outline: none; }
.more-wrap { position: relative; }
.more-menu {
  position: absolute; right: 0; top: calc(100% + 6px); width: 196px; padding: 5px; z-index: 150;
  background: var(--glass-bg); backdrop-filter: var(--glass-blur); box-shadow: var(--edge), var(--shadow-pop);
  display: flex; flex-direction: column; gap: 2px;
}
.mm-item { width: 100%; border: 0; background: transparent; padding: 6px 8px; border-radius: var(--radius-sm); font-size: var(--fs-sm); color: var(--text-2); justify-content: flex-start; gap: 8px; }
.mm-item:hover { background: var(--surface-3); color: var(--text-1); }
.stage { flex: 1; min-height: 0; display: flex; }
.wv-wrap { flex: 1; position: relative; background: var(--surface-1); }
.load-bar { position: absolute; top: 0; left: 0; right: 0; height: 2px; z-index: 5; background: linear-gradient(90deg, transparent, var(--brand), var(--text-1), transparent); background-size: 200% 100%; animation: load-slide 1.1s linear infinite; }
@keyframes load-slide { from { background-position: 200% 0; } to { background-position: -200% 0; } }
.wv { width: 100%; height: 100%; border: 0; display: inline-flex; }
.err-overlay { position: absolute; inset: 0; background: var(--surface-1); display: flex; align-items: center; justify-content: center; }
.err-card { padding: 28px 36px; text-align: center; max-width: 460px; }
.err-card h3 { margin: 0 0 8px; }
.side { width: 370px; flex: none; border-left: 1px solid var(--border); background: var(--surface-2); overflow: hidden; }
</style>
