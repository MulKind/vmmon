<script setup lang="ts">
import { computed, reactive, ref } from 'vue'
import type { VmConfig } from '@shared/types'
import { errMsg, refreshVms, toast } from '../store'
import BaseModal from './BaseModal.vue'

const props = defineProps<{ vm?: VmConfig }>()
const emit = defineEmits<{ close: []; saved: [vm: VmConfig] }>()

const f = reactive<VmConfig>(
  props.vm
    ? { ...props.vm }
    : { id: '', name: '', kind: 'ssh', host: '', port: 22, username: '', authType: 'key', privateKeyPath: '', agentPort: 9527 }
)
const initialForm = JSON.stringify(f)
const isDirty = computed(() => JSON.stringify(f) !== initialForm)
const saving = ref(false)
const pubKey = ref('')
const showAdvanced = ref(false)

/** N11: Normalize host/user/port including bracketed IPv6 syntax like [::1]:2222. */
function normalizeHostInput(rawHost: string, rawUser: string, rawPort: number): { host: string; username: string; port: number } {
  let h = (rawHost || '').trim().replace(/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//, '')
  let username = (rawUser || '').trim()
  let port = Number(rawPort) || 22
  const slash = h.indexOf('/')
  if (slash >= 0) h = h.slice(0, slash)
  const at = h.lastIndexOf('@')
  if (at >= 0) {
    if (!username) username = h.slice(0, at)
    h = h.slice(at + 1)
  }
  const bracketV6 = h.match(/^\[([^\]]+)\](?::(\d+))?$/)
  if (bracketV6) {
    h = bracketV6[1]
    if (bracketV6[2] && (!port || port === 22)) port = Number(bracketV6[2])
  } else {
    const colon = h.match(/^([^:]+):(\d+)$/)
    if (colon) {
      h = colon[1]
      if (!port || port === 22) port = Number(colon[2])
    }
  }
  return { host: h.trim(), username, port }
}

/** #9: Mirror backend H-02 secret isolation when host, port, or username changes. */
const endpointChanged = computed(() => {
  if (!props.vm) return false
  const cur = normalizeHostInput(f.host, f.username, f.port)
  return (
    cur.host !== (props.vm.host || '') ||
    (cur.port || 22) !== (props.vm.port || 22) ||
    cur.username !== (props.vm.username || '')
  )
})

const secretPlaceholder = (hasSaved?: boolean): string => {
  if (!hasSaved) return ''
  return endpointChanged.value ? '主机/端口/用户名已变更，请重新输入凭据' : '已加密保存（留空保持不变）'
}

async function pick(): Promise<void> {
  const p = await window.api.pickKey()
  if (p) f.privateKeyPath = p
}

async function gen(): Promise<void> {
  if (!f.username) return toast('请先填写用户名（会作为公钥注释，GCP 用它创建登录用户）', 'error')
  try {
    const k = await window.api.generateKey(f.username)
    f.privateKeyPath = k.privateKeyPath
    f.authType = 'key'
    pubKey.value = k.publicKey
  } catch (e) {
    toast('生成 SSH 密钥失败: ' + errMsg(e), 'error')
  }
}

async function copyPub(): Promise<void> {
  // N2: Use native clipboard IPC instead of permission-denied navigator.clipboard
  try {
    await window.api.writeClipboard(pubKey.value)
    toast('公钥已复制', 'ok')
  } catch (e) {
    toast('复制公钥失败: ' + errMsg(e), 'error')
  }
}

async function save(): Promise<void> {
  if (f.kind === 'ssh') {
    const norm = normalizeHostInput(f.host, f.username, f.port)
    f.host = norm.host
    f.username = norm.username
    f.port = norm.port
    if (!f.host || !f.username) return toast('请填写主机地址和用户名', 'error')
    if (!Number.isInteger(f.port) || f.port < 1 || f.port > 65535) {
      return toast('SSH 端口必须是 1–65535 的整数', 'error')
    }
    const ap = Number(f.agentPort || 9527)
    if (!Number.isInteger(ap) || ap < 1 || ap > 65535) {
      return toast('Agent 端口必须是 1–65535 的整数', 'error')
    }
    f.agentPort = ap
    if (f.authType === 'key' && !f.privateKeyPath) return toast('请选择或生成私钥', 'error')
  }
  if (!f.name) f.name = f.kind === 'demo' ? '演示 VM' : f.host
  saving.value = true
  try {
    const vm = await window.api.saveVm(JSON.parse(JSON.stringify(f)))
    await refreshVms()
    emit('saved', vm)
    emit('close')
  } catch (e) {
    toast('保存失败: ' + errMsg(e), 'error')
  } finally {
    saving.value = false
  }
}
</script>

<template>
  <BaseModal :dirty="isDirty" :title="vm ? '编辑虚拟机' : '添加虚拟机'" @close="emit('close')">
    <template #default="{ titleId, requestClose }">
      <header :id="titleId">{{ vm ? '编辑虚拟机' : '添加虚拟机' }}</header>
      <div class="body">
        <div class="grid2">
          <div>
            <label>显示名称</label>
            <input v-model="f.name" placeholder="如：Tokyo-Server-1" />
          </div>
          <div>
            <label>类型</label>
            <div class="seg">
              <button :class="{ on: f.kind === 'ssh' }" @click="f.kind = 'ssh'">SSH 连接</button>
              <button :class="{ on: f.kind === 'demo' }" @click="f.kind = 'demo'">演示数据</button>
            </div>
          </div>
        </div>

        <template v-if="f.kind === 'ssh'">
          <div class="grid2" style="grid-template-columns: 3fr 1fr">
            <div>
              <label>外网 IP / 主机名</label>
              <input v-model.trim="f.host" placeholder="34.84.x.x" class="mono" />
            </div>
            <div>
              <label>SSH 端口</label>
              <input v-model.number="f.port" type="number" />
            </div>
          </div>
          <div class="grid2">
            <div>
              <label>用户名</label>
              <input v-model.trim="f.username" placeholder="服务器 SSH 登录用户名" class="mono" />
            </div>
            <div>
              <label>认证方式</label>
              <div class="seg">
                <button :class="{ on: f.authType === 'key' }" @click="f.authType = 'key'">私钥</button>
                <button :class="{ on: f.authType === 'password' }" @click="f.authType = 'password'">密码</button>
                <button :class="{ on: f.authType === 'agent' }" @click="f.authType = 'agent'">ssh-agent</button>
              </div>
            </div>
          </div>

          <template v-if="f.authType === 'key'">
            <div>
              <label>私钥文件</label>
              <div class="row">
                <input v-model="f.privateKeyPath" class="mono grow" placeholder="C:\Users\...\.ssh\id_ed25519" />
                <button @click="pick">浏览…</button>
                <button title="生成新的 ed25519 密钥对" @click="gen">生成密钥</button>
              </div>
            </div>
            <div>
              <label>私钥密码（可选）</label>
              <input
                v-model="f.passphrase"
                type="password"
                :placeholder="secretPlaceholder(f.hasPassphrase)"
              />
            </div>
            <div v-if="pubKey" class="pub">
              <div class="row" style="margin-bottom: 6px">
                <b class="grow">请把下面的公钥添加到目标服务器或云控制台</b><button class="sm" @click="copyPub">复制</button>
              </div>
              <div class="mono key">{{ pubKey }}</div>
              <ol class="muted">
                <li>通用 Linux / VPS：追加到目标服务器用户的 <code class="mono">~/.ssh/authorized_keys</code></li>
                <li>GCP：Compute Engine → 元数据 → SSH 密钥 → 添加项（等待约 30 秒自动生效）</li>
                <li>AWS / 其他云：在对应实例或密钥管理面板绑定该公钥即可使用用户 <b class="mono">{{ f.username }}</b> 登录</li>
              </ol>
            </div>
          </template>
          <div v-else-if="f.authType === 'password'">
            <label>密码</label>
            <input
              v-model="f.password"
              type="password"
              :placeholder="secretPlaceholder(f.hasPassword)"
            />
            <div class="dim" style="font-size: 12px; margin-top: 4px">多数云服务器默认禁用密码登录，推荐使用 SSH 密钥</div>
          </div>
          <div v-else class="dim" style="font-size: 12px">使用 Windows OpenSSH Authentication Agent 中已加载的密钥</div>

          <a class="adv" @click="showAdvanced = !showAdvanced">{{ showAdvanced ? '▾' : '▸' }} 高级选项</a>
          <div v-if="showAdvanced" class="grid2">
            <div>
              <label>Agent 端口（VM 本机）</label>
              <input v-model.number="f.agentPort" type="number" />
            </div>
            <div>
              <label>Agent Token（自动获取，可留空）</label>
              <input
                v-model="f.agentToken"
                class="mono"
                type="password"
                :placeholder="secretPlaceholder(f.hasAgentToken)"
              />
            </div>
            <div style="grid-column: 1 / -1">
              <label>端口转发模式（隧道传输）</label>
              <div class="seg">
                <button :class="{ on: !f.forwardMode || f.forwardMode === 'auto' }" @click="f.forwardMode = 'auto'">
                  自动探测（推荐）
                </button>
                <button :class="{ on: f.forwardMode === 'direct' }" @click="f.forwardMode = 'direct'">
                  仅直连 (direct-tcpip)
                </button>
                <button :class="{ on: f.forwardMode === 'exec-relay' }" @click="f.forwardMode = 'exec-relay'">
                  SSH Exec 中继
                </button>
              </div>
              <div class="dim" style="font-size: 11.5px; margin-top: 4px">
                默认优先使用 SSH direct-tcpip；若主机禁用端口转发（如 Hoody 或 AllowTcpForwarding no）会自动回退至 Python Socket 双向中继。
              </div>
            </div>
            <div style="grid-column: 1 / -1">
              <label>已固定的 SSH 主机指纹 (TOFU 防中间人校验)</label>
              <div class="row">
                <input
                  :value="f.hostFingerprint || '（首次连接时自动绑定服务器 SHA-256 指纹）'"
                  readonly
                  class="mono grow muted"
                />
                <button v-if="f.hostFingerprint" class="sm danger" @click="f.hostFingerprint = ''">重置指纹</button>
              </div>
            </div>
            <div>
              <label>所属项目 / 分组（可选）</label>
              <input v-model="f.gcpProject" />
            </div>
            <div>
              <label>区域 / 地域（可选）</label>
              <input v-model="f.gcpZone" placeholder="ap-northeast-1 / asia-northeast1-b" />
            </div>
          </div>
        </template>
        <div v-else class="muted" style="font-size: 13px">演示模式会生成模拟的主机指标和服务，用来体验界面和交互，不会连接任何服务器。</div>
      </div>
      <footer>
        <button @click="requestClose">取消</button>
        <button class="primary" :disabled="saving" @click="save">{{ saving ? '保存中…' : '保存并连接' }}</button>
      </footer>
    </template>
  </BaseModal>
</template>

<style scoped>
.pub { background: var(--surface-1); border: 1px solid var(--info-border); border-radius: var(--radius-lg); padding: 12px; font-size: var(--fs-base); }
.key { word-break: break-all; font-size: 11.5px; background: var(--surface-0); padding: 8px; border-radius: var(--radius-sm); color: var(--brand); user-select: all; }
ol { margin: 8px 0 0; padding-left: 18px; font-size: var(--fs-sm); line-height: 1.7; }
.adv { color: var(--brand); cursor: pointer; font-size: var(--fs-base); user-select: none; }
</style>
