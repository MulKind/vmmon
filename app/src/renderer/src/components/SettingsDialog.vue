<script setup lang="ts">
import { computed, onMounted, reactive, ref } from 'vue'
import type { SecurityStatusInfo, Settings, UpdateCheckResult, VmAlertRules } from '@shared/types'
import { state, errMsg, refreshVms, toast } from '../store'
import BaseModal from './BaseModal.vue'
import Icon, { type IconName } from './Icon.vue'

const emit = defineEmits<{ close: [] }>()

type SettingsTab = 'general' | 'network' | 'alerts' | 'security' | 'about'
const activeTab = ref<SettingsTab>('general')

const DEFAULT_RULES: VmAlertRules = {
  enabled: false,
  cpuThreshold: 90,
  memThreshold: 90,
  diskThreshold: 85,
  alertOnOffline: true,
  alertOnServiceDown: true
}

function buildInitialSettings(): Settings {
  const src = state.settings
  return {
    proxy: {
      type: src?.proxy?.type || 'http',
      host: src?.proxy?.host || '127.0.0.1',
      port: src?.proxy?.port || 10808
    },
    allowDirectFallback: Boolean(src?.allowDirectFallback),
    browserUseProxy: src?.browserUseProxy !== false,
    closeToTray: src?.closeToTray !== false,
    launchAtLogin: Boolean(src?.launchAtLogin),
    startMinimized: Boolean(src?.startMinimized),
    metricsIntervalMs: src?.metricsIntervalMs || 1000,
    servicesIntervalMs: src?.servicesIntervalMs || 5000,
    historyPoints: src?.historyPoints || 300,
    notificationsEnabled: src?.notificationsEnabled !== false,
    alertCooldownMinutes: src?.alertCooldownMinutes ?? 30,
    vmAlertRules: {
      ...DEFAULT_RULES,
      ...(src?.vmAlertRules || {})
    }
  }
}

const f = reactive<Settings>(buildInitialSettings())
const initialSnapshot = ref(JSON.stringify(f))
const isDirty = computed(() => JSON.stringify(f) !== initialSnapshot.value)
const rules = computed(() => f.vmAlertRules!)

const saving = ref(false)
const testingNotify = ref(false)
const exporting = ref(false)
const importing = ref(false)
const resettingVmId = ref<string | null>(null)
const checkingUpdate = ref(false)

const secInfo = ref<SecurityStatusInfo | null>(null)
const updateResult = ref<UpdateCheckResult | null>(null)
const updateError = ref<string | null>(null)

const pinnedVms = computed(() => state.vms.filter((v) => v.kind === 'ssh' && Boolean(v.hostFingerprint)))

const NAV_ITEMS: { id: SettingsTab; icon: IconName; label: string }[] = [
  { id: 'general', icon: 'settings', label: '常规与启动' },
  { id: 'network', icon: 'globe', label: '网络与代理' },
  { id: 'alerts', icon: 'bell', label: '监控与告警' },
  { id: 'security', icon: 'shield', label: '数据与安全' },
  { id: 'about', icon: 'info', label: '关于与更新' }
]

const HISTORY_PRESETS = [
  { points: 300, label: '300 点（约 5 分钟）' },
  { points: 900, label: '900 点（约 15 分钟）' },
  { points: 1800, label: '1800 点（约 30 分钟）' }
]

onMounted(async () => {
  try {
    secInfo.value = await window.api.securityInfo()
  } catch {
    /* ignore */
  }
})

async function save(): Promise<void> {
  saving.value = true
  try {
    state.settings = await window.api.saveSettings(JSON.parse(JSON.stringify(f)))
    initialSnapshot.value = JSON.stringify(f)
    toast('设置已保存', 'ok')
    emit('close')
  } catch (e) {
    toast(errMsg(e), 'error')
  } finally {
    saving.value = false
  }
}

async function sendTestNotification(): Promise<void> {
  testingNotify.value = true
  try {
    await window.api.testNotify()
    toast('已发送测试桌面通知', 'ok')
  } catch (e) {
    toast('测试通知失败: ' + errMsg(e), 'error')
  } finally {
    testingNotify.value = false
  }
}

async function openConfigDir(): Promise<void> {
  try {
    await window.api.openConfigDir()
  } catch (e) {
    toast(errMsg(e), 'error')
  }
}

async function resetHostKey(vmId: string, vmName: string): Promise<void> {
  resettingVmId.value = vmId
  try {
    await window.api.resetHostKey(vmId)
    toast(`已重置「${vmName}」的 SSH 主机指纹，下次连接将重新固定`, 'ok')
  } catch (e) {
    toast('重置失败: ' + errMsg(e), 'error')
  } finally {
    resettingVmId.value = null
  }
}

async function doExport(): Promise<void> {
  exporting.value = true
  try {
    const res = await window.api.exportConfig()
    if (res.canceled) return
    toast(`已导出脱敏配置（${res.vmCount ?? 0} 台主机，${res.billingCount ?? 0} 个账单账号）`, 'ok')
  } catch (e) {
    toast('导出失败: ' + errMsg(e), 'error')
  } finally {
    exporting.value = false
  }
}

async function doImport(): Promise<void> {
  importing.value = true
  try {
    const res = await window.api.importConfig()
    if (res.canceled) return
    await refreshVms()
    Object.assign(f, buildInitialSettings())
    initialSnapshot.value = JSON.stringify(f)
    toast(`已导入 ${res.vmCount ?? 0} 台主机与 ${res.billingCount ?? 0} 个账单账号（未覆盖现有加密凭据）`, 'ok')
  } catch (e) {
    toast('导入失败: ' + errMsg(e), 'error')
  } finally {
    importing.value = false
  }
}

async function checkUpdate(): Promise<void> {
  checkingUpdate.value = true
  updateError.value = null
  try {
    updateResult.value = await window.api.checkUpdate()
  } catch (e) {
    updateError.value = errMsg(e)
  } finally {
    checkingUpdate.value = false
  }
}

function openExternal(url: string): void {
  void window.api.openExternal(url)
}
</script>

<template>
  <BaseModal title="软件设置" width="780px" :dirty="isDirty" modal-class="settings-modal" @close="emit('close')">
    <template #default="{ titleId, requestClose }">
      <header :id="titleId" class="settings-header">
        <span>软件设置</span>
        <button class="ghost icon" title="关闭" aria-label="关闭设置" @click="requestClose"><Icon name="x" :size="15" /></button>
      </header>

      <div class="settings-layout">
        <!-- Left sidebar navigation -->
        <aside class="settings-nav">
          <button
            v-for="item in NAV_ITEMS"
            :key="item.id"
            class="nav-btn"
            :class="{ active: activeTab === item.id }"
            @click="activeTab = item.id"
          >
            <Icon :name="item.icon" :size="15" />
            <span>{{ item.label }}</span>
          </button>
        </aside>

        <!-- Right content pane -->
        <section class="settings-pane">
          <!-- Tab 1: General & Startup -->
          <div v-if="activeTab === 'general'" class="pane-section">
            <h3>常规与系统集成</h3>
            <p class="hint">控制 VMMon 的开机启动与系统托盘行为。</p>

            <label class="check-card">
              <input v-model="f.closeToTray" type="checkbox" />
              <div>
                <div class="check-title">关闭窗口时收进系统托盘</div>
                <div class="check-desc">点击窗口右上角 ✕ 时隐藏到任务栏托盘，保持后台监控与 SSH 隧道不断开。</div>
              </div>
            </label>

            <label class="check-card">
              <input v-model="f.launchAtLogin" type="checkbox" />
              <div>
                <div class="check-title">开机自动启动 VMMon</div>
                <div class="check-desc">登录系统后自动在后台启动监控面板（打包为桌面应用后生效）。</div>
              </div>
            </label>

            <label class="check-card">
              <input v-model="f.startMinimized" type="checkbox" />
              <div>
                <div class="check-title">启动时默认最小化到托盘</div>
                <div class="check-desc">启动后静默驻留托盘不弹出主窗口，需要查看时单击托盘图标即可唤起。</div>
              </div>
            </label>
          </div>

          <!-- Tab 2: Network & Proxy -->
          <div v-if="activeTab === 'network'" class="pane-section">
            <h3>网络与代理（V2RayN）</h3>
            <p class="hint">配置 SSH 连接、多云账单 API、GitHub 更新检查与内置浏览器的代理通道。</p>

            <div class="field-block">
              <label>代理模式</label>
              <div class="seg">
                <button :class="{ on: f.proxy.type === 'http' }" @click="f.proxy.type = 'http'">HTTP 代理</button>
                <button :class="{ on: f.proxy.type === 'socks5' }" @click="f.proxy.type = 'socks5'">SOCKS5 代理</button>
                <button :class="{ on: f.proxy.type === 'none' }" @click="f.proxy.type = 'none'">直连（无代理）</button>
              </div>
            </div>

            <div v-if="f.proxy.type !== 'none'" class="grid2" style="grid-template-columns: 2fr 1fr">
              <div>
                <label>代理主机</label>
                <input v-model.trim="f.proxy.host" class="mono" placeholder="127.0.0.1" />
              </div>
              <div>
                <label>代理端口</label>
                <input v-model.number="f.proxy.port" type="number" class="mono" placeholder="10808" />
              </div>
            </div>

            <label v-if="f.proxy.type !== 'none'" class="check-card">
              <input v-model="f.allowDirectFallback" type="checkbox" />
              <div>
                <div class="check-title">代理失败时允许尝试直连</div>
                <div class="check-desc">默认关闭以保护本机真实出口 IP；仅在本地代理偶尔未启动且允许直连时勾选。</div>
              </div>
            </label>

            <label class="check-card">
              <input v-model="f.browserUseProxy" type="checkbox" />
              <div>
                <div class="check-title">内置浏览器外部域名走代理</div>
                <div class="check-desc">
                  访问外部云控制台或域名时复用此代理；本地 SSH 隧道 <span class="mono">127.0.0.1 / localhost</span> 始终直连。
                </div>
              </div>
            </label>
          </div>

          <!-- Tab 3: Monitoring & Alerts -->
          <div v-if="activeTab === 'alerts'" class="pane-section">
            <h3>监控采集与桌面告警</h3>
            <p class="hint">调整采集频率、折线图历史窗口，以及主机与服务异常桌面通知规则。</p>

            <div class="grid2">
              <div>
                <label>主机指标刷新间隔（毫秒）</label>
                <input v-model.number="f.metricsIntervalMs" type="number" min="500" step="500" />
              </div>
              <div>
                <label>服务状态刷新间隔（毫秒）</label>
                <input v-model.number="f.servicesIntervalMs" type="number" min="2000" step="1000" />
              </div>
            </div>

            <div class="field-block">
              <label>折线图历史保留点数</label>
              <div class="seg">
                <button
                  v-for="p in HISTORY_PRESETS"
                  :key="p.points"
                  :class="{ on: f.historyPoints === p.points }"
                  @click="f.historyPoints = p.points"
                >
                  {{ p.label }}
                </button>
              </div>
            </div>

            <div class="divider" />

            <div class="row-between">
              <label class="row" style="cursor: pointer; color: var(--text-1); font-weight: 500">
                <input v-model="f.notificationsEnabled" type="checkbox" style="width: auto" />
                启用系统桌面通知（主机告警 + 多云预算告警共用通道）
              </label>
              <button class="sm" :disabled="testingNotify" @click="sendTestNotification">
                <Icon name="bell" :size="13" /> {{ testingNotify ? '发送中…' : '发送测试通知' }}
              </button>
            </div>

            <div v-if="f.notificationsEnabled" class="sub-box">
              <div class="grid2" style="align-items: end">
                <div>
                  <label>同一告警冷却时间（分钟）</label>
                  <input v-model.number="f.alertCooldownMinutes" type="number" min="1" max="1440" />
                </div>
                <label class="row" style="cursor: pointer; color: var(--text-1); padding-bottom: 8px">
                  <input v-model="rules.enabled" type="checkbox" style="width: auto" />
                  开启主机资源与服务异常告警
                </label>
              </div>

              <template v-if="rules.enabled">
                <div class="grid3">
                  <div>
                    <label>CPU 阈值 (%)</label>
                    <input v-model.number="rules.cpuThreshold" type="number" min="10" max="100" />
                  </div>
                  <div>
                    <label>内存阈值 (%)</label>
                    <input v-model.number="rules.memThreshold" type="number" min="10" max="100" />
                  </div>
                  <div>
                    <label>磁盘阈值 (%)</label>
                    <input v-model.number="rules.diskThreshold" type="number" min="10" max="100" />
                  </div>
                </div>
                <div class="row" style="gap: 18px; margin-top: 4px">
                  <label class="row" style="cursor: pointer; color: var(--text-1)">
                    <input v-model="rules.alertOnOffline" type="checkbox" style="width: auto" />
                    虚拟机 SSH 意外断线时通知
                  </label>
                  <label class="row" style="cursor: pointer; color: var(--text-1)">
                    <input v-model="rules.alertOnServiceDown" type="checkbox" style="width: auto" />
                    监控服务宕机（down）时通知
                  </label>
                </div>
              </template>
            </div>
          </div>

          <!-- Tab 4: Data & Security -->
          <div v-if="activeTab === 'security'" class="pane-section">
            <h3>数据存储、安全与迁移</h3>
            <p class="hint">查看本机凭据加密状态、导出/导入脱敏配置，以及管理已固定的 SSH 主机公钥指纹。</p>

            <div class="info-card">
              <div class="row-between">
                <div>
                  <div class="info-label">凭据加密后端</div>
                  <div class="info-val">
                    <span class="badge" :class="secInfo?.encryptionSecure ? 'status-ok' : 'status-err'">
                      {{ secInfo?.encryptionSecure ? '已启用硬件/系统级加密' : '未启用安全加密' }}
                    </span>
                    <span class="mono muted" style="margin-left: 8px">{{ secInfo?.storageBackend || '检测中…' }}</span>
                  </div>
                </div>
                <button class="sm" @click="openConfigDir"><Icon name="folder-open" :size="13" /> 打开配置目录</button>
              </div>
              <div class="mono muted path-line">{{ secInfo?.configFile || '—' }}</div>
            </div>

            <div class="info-card">
              <div class="info-label">脱敏配置导出 / 导入</div>
              <div class="check-desc" style="margin: 4px 0 10px">
                导出文件仅包含主机列表、监控设置与多云账单账号结构，<strong>自动剔除所有 SSH 密码、私钥、Agent Token 与云厂商密钥</strong>；导入时不会覆盖本机已保存的加密凭据。
              </div>
              <div class="row" style="gap: 10px">
                <button class="sm" :disabled="exporting" @click="doExport">
                  <Icon name="upload" :size="13" /> {{ exporting ? '导出中…' : '导出脱敏配置 (.json)' }}
                </button>
                <button class="sm" :disabled="importing" @click="doImport">
                  <Icon name="download" :size="13" /> {{ importing ? '导入中…' : '导入配置文件 (.json)' }}
                </button>
              </div>
            </div>

            <div class="info-card">
              <div class="info-label">已固定的 SSH 主机指纹（TOFU）</div>
              <div v-if="pinnedVms.length === 0" class="muted" style="font-size: 12px; margin-top: 6px">
                暂无已固定的 SSH 主机公钥指纹。首次成功连接 SSH 虚拟机后会自动记录。
              </div>
              <div v-else class="fp-list">
                <div v-for="vm in pinnedVms" :key="vm.id" class="fp-row">
                  <div class="fp-meta">
                    <div class="fp-name">
                      {{ vm.name }}
                      <span class="mono muted" style="font-size: 11px; margin-left: 6px">{{ vm.host }}:{{ vm.port }}</span>
                    </div>
                    <div class="mono fp-hash" :title="vm.hostFingerprint">{{ vm.hostFingerprint }}</div>
                  </div>
                  <button
                    class="sm danger"
                    :disabled="resettingVmId === vm.id"
                    @click="resetHostKey(vm.id, vm.name)"
                  >
                    {{ resettingVmId === vm.id ? '重置中…' : '重置' }}
                  </button>
                </div>
              </div>
            </div>
          </div>

          <!-- Tab 5: About & Updates -->
          <div v-if="activeTab === 'about'" class="pane-section">
            <h3>关于 VMMon</h3>
            <p class="hint">多云 Linux 服务器实时监控、内置隧道浏览器、SSH 交互终端与六云账单中心。</p>

            <div class="ver-grid">
              <div class="ver-item">
                <span class="ver-k">桌面端版本</span>
                <span class="ver-v mono">v{{ secInfo?.appVersion || '—' }}</span>
              </div>
              <div class="ver-item">
                <span class="ver-k">内置 Agent 版本</span>
                <span class="ver-v mono">v{{ secInfo?.agentVersion || '—' }}</span>
              </div>
              <div class="ver-item">
                <span class="ver-k">Electron 运行时</span>
                <span class="ver-v mono">v{{ secInfo?.electronVersion || '—' }}</span>
              </div>
              <div class="ver-item">
                <span class="ver-k">Node.js</span>
                <span class="ver-v mono">v{{ secInfo?.nodeVersion || '—' }}</span>
              </div>
            </div>

            <div class="info-card">
              <div class="row-between">
                <div>
                  <div class="info-label">检查 GitHub 新版本</div>
                  <div class="check-desc">通过已配置的代理访问 GitHub Releases 检查最新桌面端发布。</div>
                </div>
                <button class="sm primary" :disabled="checkingUpdate" @click="checkUpdate">
                  <Icon name="refresh" :size="13" :class="{ spin: checkingUpdate }" /> {{ checkingUpdate ? '检查中…' : '检查更新' }}
                </button>
              </div>

              <div v-if="updateError" class="update-box err-box">
                检查失败：{{ updateError }}
              </div>
              <div v-else-if="updateResult" class="update-box" :class="updateResult.hasUpdate ? 'has-update' : 'up-to-date'">
                <div class="row-between">
                  <strong v-if="updateResult.hasUpdate">
                    发现新版本 v{{ updateResult.latestVersion }}（当前 v{{ updateResult.currentVersion }}）
                  </strong>
                  <strong v-else>
                    当前已是最新版本（v{{ updateResult.currentVersion }}）
                  </strong>
                  <button
                    v-if="updateResult.hasUpdate"
                    class="sm primary"
                    @click="openExternal(updateResult.releaseUrl)"
                  >
                    <Icon name="external-link" :size="13" /> 前往下载
                  </button>
                </div>
                <pre v-if="updateResult.hasUpdate && updateResult.notes" class="release-notes">{{ updateResult.notes }}</pre>
              </div>
            </div>

            <div class="row" style="gap: 10px">
              <button class="sm" @click="openExternal('https://github.com/MulKind/vmmon')">
                <Icon name="external-link" :size="13" /> GitHub 仓库
              </button>
              <button class="sm" @click="openExternal('https://github.com/MulKind/vmmon/releases')">
                <Icon name="external-link" :size="13" /> 历史发布版本
              </button>
            </div>
          </div>
        </section>
      </div>

      <footer>
        <span v-if="isDirty" class="dirty-hint">有未保存的更改</span>
        <span class="grow" />
        <button @click="requestClose">取消</button>
        <button class="primary" :disabled="saving" @click="save">{{ saving ? '保存中…' : '保存' }}</button>
      </footer>
    </template>
  </BaseModal>
</template>

<style scoped>
:deep(.settings-modal) {
  max-width: 94vw;
  max-height: 86vh;
  display: flex;
  flex-direction: column;
  padding: 0;
  overflow: hidden;
}
.settings-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 14px 18px;
  border-bottom: 1px solid var(--border);
  font-size: 15px;
  font-weight: 600;
}
.settings-layout {
  display: flex;
  flex: 1;
  min-height: 440px;
  max-height: 66vh;
  overflow: hidden;
}
.settings-nav {
  width: 176px;
  flex-shrink: 0;
  border-right: 1px solid var(--border);
  padding: 12px 8px;
  display: flex;
  flex-direction: column;
  gap: 4px;
  background: var(--surface-0);
}
.nav-btn {
  display: flex;
  align-items: center;
  gap: 8px;
  width: 100%;
  text-align: left;
  padding: 9px 12px;
  border-radius: var(--radius-md);
  border: 1px solid transparent;
  background: transparent;
  color: var(--text-2);
  font-size: var(--fs-base);
  cursor: pointer;
  transition: background var(--dur-fast) var(--ease-out), color var(--dur-fast) var(--ease-out);
}
.nav-btn:hover {
  background: var(--surface-3);
  color: var(--text-1);
}
.nav-btn.active {
  background: var(--brand-soft);
  border-color: var(--info-border);
  color: var(--brand);
  font-weight: 500;
}
.settings-pane {
  flex: 1;
  overflow-y: auto;
  padding: 18px 22px;
}
.pane-section {
  display: flex;
  flex-direction: column;
  gap: 14px;
}
.pane-section h3 {
  margin: 0;
  font-size: 15px;
  font-weight: 600;
  color: var(--text-1);
}
.hint {
  margin: -6px 0 4px;
  font-size: var(--fs-sm);
  color: var(--text-2);
}
.field-block {
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.check-card {
  display: flex;
  align-items: flex-start;
  gap: 10px;
  padding: 10px 12px;
  border: 1px solid var(--border);
  border-radius: var(--radius-md);
  background: var(--surface-1);
  cursor: pointer;
}
.check-card input[type='checkbox'] {
  width: auto;
  margin-top: 3px;
}
.check-title {
  font-size: var(--fs-base);
  font-weight: 500;
  color: var(--text-1);
}
.check-desc {
  font-size: var(--fs-sm);
  color: var(--text-2);
  margin-top: 2px;
  line-height: 1.45;
}
.divider {
  height: 1px;
  background: var(--border);
  margin: 2px 0;
}
.row-between {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
}
.sub-box {
  display: flex;
  flex-direction: column;
  gap: 12px;
  padding: 12px;
  border: 1px solid var(--border);
  border-radius: var(--radius-md);
  background: var(--surface-1);
}
.grid3 {
  display: grid;
  grid-template-columns: repeat(3, 1fr);
  gap: 10px;
}
.info-card {
  padding: 12px 14px;
  border: 1px solid var(--border);
  border-radius: var(--radius-md);
  background: var(--surface-1);
}
.info-label {
  font-size: var(--fs-base);
  font-weight: 500;
  color: var(--text-1);
}
.info-val {
  margin-top: 6px;
  display: flex;
  align-items: center;
  flex-wrap: wrap;
}
.path-line {
  margin-top: 8px;
  font-size: var(--fs-xs);
  word-break: break-all;
}
.status-ok {
  background: var(--ok-bg);
  border-color: var(--ok-border);
  color: var(--ok);
}
.status-err {
  background: var(--danger-bg);
  border-color: var(--danger-border);
  color: var(--danger);
}
.dirty-hint {
  font-size: var(--fs-sm);
  color: var(--warn);
}
.fp-list {
  display: flex;
  flex-direction: column;
  gap: 8px;
  margin-top: 8px;
}
.fp-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 8px 10px;
  border-radius: var(--radius-sm);
  background: var(--surface-0);
  border: 1px solid var(--border);
}
.fp-meta {
  min-width: 0;
  flex: 1;
}
.fp-name {
  font-size: var(--fs-sm);
  font-weight: 500;
  color: var(--text-1);
}
.fp-hash {
  font-size: var(--fs-xs);
  color: var(--text-2);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  margin-top: 2px;
}
.ver-grid {
  display: grid;
  grid-template-columns: repeat(2, 1fr);
  gap: 10px;
}
.ver-item {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 10px 12px;
  border: 1px solid var(--border);
  border-radius: var(--radius-md);
  background: var(--surface-1);
}
.ver-k {
  font-size: var(--fs-sm);
  color: var(--text-2);
}
.ver-v {
  font-size: var(--fs-base);
  font-weight: 500;
  color: var(--text-1);
}
.update-box {
  margin-top: 10px;
  padding: 10px 12px;
  border-radius: var(--radius-sm);
  font-size: var(--fs-sm);
  border: 1px solid transparent;
}
.update-box.up-to-date {
  background: var(--ok-bg);
  border-color: var(--ok-border);
  color: var(--ok);
}
.update-box.has-update {
  background: var(--info-bg);
  border-color: var(--info-border);
  color: var(--text-1);
}
.update-box.err-box {
  background: var(--danger-bg);
  border-color: var(--danger-border);
  color: var(--danger);
}
.release-notes {
  margin: 8px 0 0;
  padding: 8px;
  border-radius: var(--radius-sm);
  background: var(--surface-0);
  color: var(--text-2);
  font-size: var(--fs-xs);
  white-space: pre-wrap;
  max-height: 120px;
  overflow-y: auto;
  font-family: inherit;
}
:deep(.settings-modal) footer {
  padding: 12px 18px;
  border-top: 1px solid var(--border);
  display: flex;
  align-items: center;
  justify-content: flex-end;
  gap: 8px;
}
</style>
