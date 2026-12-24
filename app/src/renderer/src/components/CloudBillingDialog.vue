<script setup lang="ts">
import { computed, reactive, ref } from 'vue'
import type { CloudBillingAccount, CloudProvider, CreditGrant } from '@shared/types'
import { state, errMsg, toast, askConfirm } from '../store'
import BaseModal from './BaseModal.vue'
import Icon from './Icon.vue'

const props = defineProps<{
  account?: CloudBillingAccount | null
}>()

const emit = defineEmits<{
  close: []
  saved: [accountId: string]
  deleted: [accountId: string]
}>()

const PROVIDERS: { id: CloudProvider; label: string; defaultCurrency: string; defaultInterval: number; color: string }[] = [
  { id: 'gcp', label: 'Google Cloud (GCP)', defaultCurrency: 'USD', defaultInterval: 30, color: '#4285F4' },
  { id: 'aws', label: 'AWS Cost Explorer', defaultCurrency: 'USD', defaultInterval: 720, color: '#FF9900' },
  { id: 'azure', label: 'Microsoft Azure', defaultCurrency: 'USD', defaultInterval: 60, color: '#0078D4' },
  { id: 'aliyun', label: '阿里云 (Aliyun)', defaultCurrency: 'CNY', defaultInterval: 60, color: '#FF6A00' },
  { id: 'tencent', label: '腾讯云 (Tencent)', defaultCurrency: 'CNY', defaultInterval: 60, color: '#00A4FF' },
  { id: 'huawei', label: '华为云 (Huawei)', defaultCurrency: 'CNY', defaultInterval: 60, color: '#CF0A2C' }
]

function buildInitial(): CloudBillingAccount {
  if (props.account) {
    const c: CloudBillingAccount = JSON.parse(JSON.stringify(props.account))
    if (!c.creditGrants) c.creditGrants = []
    if (!c.budgetAlertPct) c.budgetAlertPct = 80
    return c
  }
  return {
    id: '',
    name: 'Google Cloud',
    provider: 'gcp',
    mode: 'api',
    currency: 'USD',
    budgetAlertPct: 80,
    autoRefreshMinutes: 30,
    creditGrants: [],
    gcpDatasetId: 'billing_export',
    awsRegion: 'us-east-1'
  }
}

const f = reactive<CloudBillingAccount>(buildInitial())
const saving = ref(false)
const showGuide = ref(false)
const showPasteJson = ref(false)
const isEditing = computed(() => Boolean(props.account?.id))

function switchProvider(p: CloudProvider): void {
  if (isEditing.value) return
  const meta = PROVIDERS.find((x) => x.id === p)!
  f.provider = p
  if (!f.name || PROVIDERS.some((x) => x.label.startsWith(f.name) || f.name === x.label || f.name === 'Google Cloud')) {
    f.name = meta.label
  }
  f.currency = meta.defaultCurrency
  f.autoRefreshMinutes = meta.defaultInterval
  if (p === 'gcp' && !f.gcpDatasetId) f.gcpDatasetId = 'billing_export'
  if (p === 'aws' && !f.awsRegion) f.awsRegion = 'us-east-1'
  if (p === 'huawei' && !f.huaweiSite) f.huaweiSite = 'cn'
}

async function pickJsonFile(): Promise<void> {
  try {
    const picked = await window.api.pickJson()
    if (!picked) return
    f.gcpServiceAccountJson = picked.stagedToken
    f.gcpServiceAccountEmail = picked.clientEmail
    if (!f.gcpProjectId && picked.projectId) f.gcpProjectId = picked.projectId
    showPasteJson.value = false
    toast(`已加载服务账号: ${picked.clientEmail}`, 'ok')
  } catch (e) {
    toast('加载服务账号 JSON 失败: ' + errMsg(e), 'error')
  }
}

function applyJsonText(raw: string): void {
  try {
    const j = JSON.parse(raw) as { client_email?: string; project_id?: string; private_key?: string }
    if (!j.client_email || !j.private_key) {
      toast('该 JSON 不包含服务账号 client_email / private_key', 'error')
      return
    }
    f.gcpServiceAccountJson = raw
    f.gcpServiceAccountEmail = j.client_email
    if (!f.gcpProjectId && j.project_id) f.gcpProjectId = j.project_id
    toast(`已加载服务账号: ${j.client_email}`, 'ok')
  } catch {
    toast('JSON 解析失败，请检查文件内容', 'error')
  }
}

function addGrant(): void {
  const g: CreditGrant = {
    id: 'g-' + Date.now().toString(36),
    name: '活动赠金',
    totalAmount: 100
  }
  f.creditGrants.push(g)
}

function removeGrant(idx: number): void {
  f.creditGrants.splice(idx, 1)
}

async function save(): Promise<void> {
  if (!f.name.trim()) return toast('请填写账户显示名称', 'error')
  if (f.mode === 'api') {
    if (f.provider === 'gcp') {
      if (!f.gcpServiceAccountJson && !f.hasGcpKey) return toast('请先选择或粘贴 GCP 服务账号密钥 JSON', 'error')
      if (!f.gcpProjectId?.trim()) return toast('请填写 BigQuery 所在的 Project ID', 'error')
      if (!f.gcpDatasetId?.trim()) return toast('请填写 BigQuery Dataset 名称', 'error')
    } else if (f.provider === 'aws') {
      if (!f.awsAccessKeyId?.trim()) return toast('请填写 AWS Access Key ID', 'error')
      if (!f.awsSecretAccessKey && !f.hasAwsSecret) return toast('请填写 AWS Secret Access Key', 'error')
    } else if (f.provider === 'azure') {
      if (!f.azureTenantId?.trim() || !f.azureClientId?.trim() || !f.azureSubscriptionId?.trim()) {
        return toast('请完整填写 Tenant ID、Client ID 与 Subscription ID', 'error')
      }
      if (!f.azureClientSecret && !f.hasAzureSecret) return toast('请填写 Azure Client Secret', 'error')
    } else if (f.provider === 'aliyun') {
      if (!f.aliyunAccessKeyId?.trim()) return toast('请填写阿里云 AccessKey ID', 'error')
      if (!f.aliyunAccessKeySecret && !f.hasAliyunSecret) return toast('请填写阿里云 AccessKey Secret', 'error')
    } else if (f.provider === 'tencent') {
      if (!f.tencentSecretId?.trim()) return toast('请填写腾讯云 SecretId', 'error')
      if (!f.tencentSecretKey && !f.hasTencentSecret) return toast('请填写腾讯云 SecretKey', 'error')
    } else if (f.provider === 'huawei') {
      if (!f.huaweiAccessKey?.trim()) return toast('请填写华为云 Access Key (AK)', 'error')
      if (!f.huaweiSecretKey && !f.hasHuaweiSecret) return toast('请填写华为云 Secret Key (SK)', 'error')
    }
  }

  saving.value = true
  try {
    const payload: CloudBillingAccount = JSON.parse(JSON.stringify(f))
    const res = await window.api.saveCloudBillingAccount(payload)
    const idx = state.cloudBillingAccounts.findIndex((a) => a.id === res.account.id)
    if (idx >= 0) state.cloudBillingAccounts[idx] = res.account
    else state.cloudBillingAccounts.push(res.account)
    if (res.summary) state.cloudBillingSummaries[res.account.id] = res.summary
    else delete state.cloudBillingSummaries[res.account.id]
    toast(`已保存「${res.account.name}」并完成同步`, 'ok')
    emit('saved', res.account.id)
    emit('close')
  } catch (e) {
    toast('保存或拉取失败: ' + errMsg(e), 'error')
  } finally {
    saving.value = false
  }
}

async function removeAccount(): Promise<void> {
  if (!f.id) return
  const ok = await askConfirm({
    title: `移除云账单账户「${f.name}」`,
    message: '仅从本地移除此账单配置与加密凭据，不会影响云端任何资源或计费状态。',
    confirmText: '确认移除',
    danger: true
  })
  if (!ok) return
  try {
    await window.api.deleteCloudBillingAccount(f.id)
    state.cloudBillingAccounts = state.cloudBillingAccounts.filter((a) => a.id !== f.id)
    delete state.cloudBillingSummaries[f.id]
    toast(`已移除「${f.name}」`, 'ok')
    emit('deleted', f.id)
    emit('close')
  } catch (e) {
    toast('移除失败: ' + errMsg(e), 'error')
  }
}
</script>

<template>
  <BaseModal title="云账单账户配置" width="720px" @close="emit('close')">
    <template #default="{ titleId }">
      <header :id="titleId">
        {{ isEditing ? `编辑云账单账户 · ${f.name}` : '添加云账单账户' }}
        <span class="grow" />
        <button class="ghost sm" @click="showGuide = !showGuide">
          <Icon name="book-open" :size="13" />
          {{ showGuide ? '收起权限指引' : '只读 API 权限指引' }}
        </button>
      </header>

      <div class="body">
        <!-- Provider selector -->
        <div>
          <label>选择云厂商</label>
          <div class="provider-grid">
            <button
              v-for="p in PROVIDERS"
              :key="p.id"
              class="pbtn"
              :class="{ on: f.provider === p.id }"
              :disabled="isEditing && f.provider !== p.id"
              @click="switchProvider(p.id)"
            >
              <span class="pdot" :style="{ background: p.color }" />
              {{ p.label }}
            </button>
          </div>
        </div>

        <!-- Contextual permission guide -->
        <div v-if="showGuide" class="guide card">
          <template v-if="f.provider === 'gcp'">
            <b>GCP BigQuery 结算导出只读权限</b>
            <p class="muted">在 GCP 控制台开启「结算 → 标准使用费导出」至 BigQuery 数据集（默认 <code>billing_export</code>），创建服务账号并授予 <code>BigQuery Data Viewer</code> + <code>BigQuery Job User</code>（可选 <code>Billing Account Viewer</code>），下载 JSON 密钥导入即可。</p>
          </template>
          <template v-else-if="f.provider === 'aws'">
            <b>AWS Cost Explorer 只读权限（按次计费提示）</b>
            <p class="muted">在 IAM 为只读用户授予 <code>ce:GetCostAndUsage</code> 权限即可。<b>注意：AWS Cost Explorer API 每次请求收费 $0.01</b>，单次刷新调用 2 次（$0.02），建议保持自动刷新 ≥ 720 分钟或改为 0（手动按需刷新）。</p>
          </template>
          <template v-else-if="f.provider === 'azure'">
            <b>Azure Cost Management 只读权限</b>
            <p class="muted">在 Microsoft Entra ID 注册应用并创建 Client Secret，在目标订阅的「访问控制 (IAM)」中为该服务主体分配 <code>Cost Management Reader</code> 角色即可。</p>
          </template>
          <template v-else-if="f.provider === 'aliyun'">
            <b>阿里云 BSSOpenApi 只读权限</b>
            <p class="muted">在 RAM 控制台创建子用户并授予系统策略 <code>AliyunBSSReadOnlyAccess</code>，即可直接实时读取账户现金余额、可用代金券余额及月度账单明细。</p>
          </template>
          <template v-else-if="f.provider === 'tencent'">
            <b>腾讯云 Billing 只读权限</b>
            <p class="muted">在 CAM 控制台创建子账号并授予 <code>QcloudFinanceReadOnlyAccess</code>（或账单只读策略），即可直接读取现金余额、赠送金、代金券及按产品月账单。</p>
          </template>
          <template v-else-if="f.provider === 'huawei'">
            <b>华为云 BSS 费用中心只读权限</b>
            <p class="muted">在华为云「统一身份认证 IAM → 访问密钥」生成 AK/SK，并为该 IAM 用户授予 <code>BSS ReadOnlyAccess</code> 策略，即可直接读取现金余额、奖励金、可用优惠券及按云服务月度汇总账单（支持中国站与国际站）。</p>
          </template>
        </div>

        <div class="grid2">
          <div>
            <label>账户显示名称</label>
            <input v-model.trim="f.name" placeholder="例如：AWS 生产账号 / 阿里云个人" />
          </div>
          <div>
            <label>数据模式</label>
            <div class="seg">
              <button :class="{ on: f.mode === 'api' }" @click="f.mode = 'api'">真实 API</button>
              <button :class="{ on: f.mode === 'demo' }" @click="f.mode = 'demo'">演示预览</button>
              <button :class="{ on: f.mode === 'unconfigured' }" @click="f.mode = 'unconfigured'">暂停</button>
            </div>
          </div>
        </div>

        <!-- Provider-specific credentials -->
        <template v-if="f.mode === 'api'">
          <!-- GCP -->
          <template v-if="f.provider === 'gcp'">
            <div>
              <label>GCP 服务账号密钥 (Service Account JSON，主进程加密存储)</label>
              <div class="row">
                <div class="sa-status grow mono ellipsis">
                  <template v-if="f.gcpServiceAccountEmail">
                    <Icon name="check" :size="13" style="color: var(--ok)" /> {{ f.gcpServiceAccountEmail }}
                  </template>
                  <span v-else class="muted">尚未加载服务账号 JSON 密钥</span>
                </div>
                <button @click="pickJsonFile">选择 JSON 文件…</button>
                <button class="ghost sm" @click="showPasteJson = !showPasteJson">
                  {{ showPasteJson ? '收起粘贴' : '粘贴文本' }}
                </button>
              </div>
              <textarea
                v-if="showPasteJson"
                rows="3"
                class="mono"
                style="margin-top: 8px; font-size: 11.5px"
                placeholder='粘贴完整的 {"type": "service_account", ...} JSON 内容'
                :value="f.gcpServiceAccountJson?.startsWith('__STAGED_SA__:') ? '' : f.gcpServiceAccountJson || ''"
                @change="applyJsonText(($event.target as HTMLTextAreaElement).value)"
              />
            </div>
            <div class="grid2">
              <div>
                <label>BigQuery Project ID</label>
                <input v-model.trim="f.gcpProjectId" class="mono" placeholder="my-gcp-project-123" />
              </div>
              <div>
                <label>BigQuery Dataset 名称</label>
                <input v-model.trim="f.gcpDatasetId" class="mono" placeholder="billing_export" />
              </div>
            </div>
            <div class="grid2">
              <div>
                <label>账单表名（可选，留空自动识别）</label>
                <input v-model.trim="f.gcpTableId" class="mono" placeholder="gcp_billing_export_v1_XXXXXX" />
              </div>
              <div>
                <label>结算账户 ID（可选）</label>
                <input v-model.trim="f.gcpBillingAccountId" class="mono" placeholder="01ABCD-234567-89EF01" />
              </div>
            </div>
          </template>

          <!-- AWS -->
          <template v-else-if="f.provider === 'aws'">
            <div class="grid2">
              <div>
                <label>AWS Access Key ID</label>
                <input v-model.trim="f.awsAccessKeyId" class="mono" placeholder="AKIA..." />
              </div>
              <div>
                <label>AWS Secret Access Key（加密存储）</label>
                <input
                  v-model.trim="f.awsSecretAccessKey"
                  type="password"
                  class="mono"
                  :placeholder="f.hasAwsSecret ? '已加密保存（留空保持不变）' : '输入 Secret Access Key'"
                />
              </div>
            </div>
            <div class="grid2">
              <div>
                <label>Session Token（可选，STS 临时凭证用）</label>
                <input v-model.trim="f.awsSessionToken" type="password" class="mono" placeholder="可选" />
              </div>
              <div>
                <label>默认区域标记</label>
                <input v-model.trim="f.awsRegion" class="mono" placeholder="us-east-1" />
              </div>
            </div>
          </template>

          <!-- Azure -->
          <template v-else-if="f.provider === 'azure'">
            <div class="grid2">
              <div>
                <label>Tenant ID（目录 ID）</label>
                <input v-model.trim="f.azureTenantId" class="mono" placeholder="xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx" />
              </div>
              <div>
                <label>Subscription ID（订阅 ID）</label>
                <input v-model.trim="f.azureSubscriptionId" class="mono" placeholder="xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx" />
              </div>
            </div>
            <div class="grid2">
              <div>
                <label>Client ID（应用程序 ID）</label>
                <input v-model.trim="f.azureClientId" class="mono" placeholder="xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx" />
              </div>
              <div>
                <label>Client Secret（加密存储）</label>
                <input
                  v-model.trim="f.azureClientSecret"
                  type="password"
                  class="mono"
                  :placeholder="f.hasAzureSecret ? '已加密保存（留空保持不变）' : '输入 Client Secret'"
                />
              </div>
            </div>
          </template>

          <!-- Aliyun -->
          <template v-else-if="f.provider === 'aliyun'">
            <div class="grid2">
              <div>
                <label>阿里云 AccessKey ID</label>
                <input v-model.trim="f.aliyunAccessKeyId" class="mono" placeholder="LTAI5t..." />
              </div>
              <div>
                <label>阿里云 AccessKey Secret（加密存储）</label>
                <input
                  v-model.trim="f.aliyunAccessKeySecret"
                  type="password"
                  class="mono"
                  :placeholder="f.hasAliyunSecret ? '已加密保存（留空保持不变）' : '输入 AccessKey Secret'"
                />
              </div>
            </div>
          </template>

          <!-- Tencent -->
          <template v-else-if="f.provider === 'tencent'">
            <div class="grid2">
              <div>
                <label>腾讯云 SecretId</label>
                <input v-model.trim="f.tencentSecretId" class="mono" placeholder="AKID..." />
              </div>
              <div>
                <label>腾讯云 SecretKey（加密存储）</label>
                <input
                  v-model.trim="f.tencentSecretKey"
                  type="password"
                  class="mono"
                  :placeholder="f.hasTencentSecret ? '已加密保存（留空保持不变）' : '输入 SecretKey'"
                />
              </div>
            </div>
          </template>

          <!-- Huawei Cloud -->
          <template v-else-if="f.provider === 'huawei'">
            <div class="grid2">
              <div>
                <label>华为云 Access Key (AK)</label>
                <input v-model.trim="f.huaweiAccessKey" class="mono" placeholder="输入 IAM Access Key" />
              </div>
              <div>
                <label>华为云 Secret Key (SK，加密存储)</label>
                <input
                  v-model.trim="f.huaweiSecretKey"
                  type="password"
                  class="mono"
                  :placeholder="f.hasHuaweiSecret ? '已加密保存（留空保持不变）' : '输入 IAM Secret Key'"
                />
              </div>
            </div>
            <div>
              <label>站点区域</label>
              <div class="seg">
                <button :class="{ on: (f.huaweiSite || 'cn') === 'cn' }" @click="f.huaweiSite = 'cn'; f.currency = 'CNY'">
                  中国站 (bss.myhuaweicloud.com · CNY)
                </button>
                <button :class="{ on: f.huaweiSite === 'intl' }" @click="f.huaweiSite = 'intl'; f.currency = 'USD'">
                  国际站 (bss-intl.myhuaweicloud.com · USD)
                </button>
              </div>
            </div>
          </template>
        </template>

        <!-- Budget, Alerts & Refresh -->
        <div class="section-box">
          <b style="font-size: 13px">月度预算、告警阈值与刷新周期</b>
          <div class="grid4" style="margin-top: 8px">
            <div>
              <label>币种</label>
              <select v-model="f.currency">
                <option value="USD">USD ($)</option>
                <option value="CNY">CNY (¥)</option>
                <option value="HKD">HKD</option>
                <option value="EUR">EUR (€)</option>
                <option value="JPY">JPY (¥)</option>
                <option value="TWD">TWD</option>
              </select>
            </div>
            <div>
              <label>月度预算（可选）</label>
              <input v-model.number="f.monthlyBudget" type="number" min="0" step="1" placeholder="如 50" />
            </div>
            <div>
              <label>预算预警线 (%)</label>
              <input v-model.number="f.budgetAlertPct" type="number" min="10" max="100" step="5" placeholder="80" />
            </div>
            <div>
              <label>余量过低告警阈值</label>
              <input v-model.number="f.creditLowThreshold" type="number" min="0" step="1" placeholder="如 10" />
            </div>
          </div>
          <div class="grid2" style="margin-top: 8px">
            <div>
              <label>后台自动刷新间隔（分钟，0 = 仅手动刷新）</label>
              <input v-model.number="f.autoRefreshMinutes" type="number" min="0" step="10" />
            </div>
            <div class="dim" style="align-self: end; font-size: 11.5px; padding-bottom: 6px">
              触发预算超支/预警或余量偏低时，将弹出系统桌面通知并在账单顶部展示告警横幅。
            </div>
          </div>
        </div>

        <!-- Optional Manual Credit Grants (primarily for GCP / AWS / Azure where API doesn't expose initial wallet) -->
        <div v-if="f.provider !== 'aliyun' && f.provider !== 'tencent' && f.provider !== 'huawei'" class="section-box">
          <div class="row" style="margin-bottom: 6px">
            <div class="grow">
              <b style="font-size: 13px">手动/同步赠金池（可选，无赠金请留空）</b>
              <div class="dim" style="font-size: 11.5px">
                阿里云、腾讯云与华为云会自动从 API 拉取真实代金券/优惠券；GCP/AWS/Azure 如持有赠金可在此手动登记。
              </div>
            </div>
            <button v-if="f.creditGrants.length" class="sm danger" @click="f.creditGrants = []">清空</button>
            <button class="sm" @click="addGrant"><Icon name="plus" :size="12" /> 添加赠金</button>
          </div>
          <div v-for="(g, i) in f.creditGrants" :key="g.id" class="grant-row card">
            <div>
              <label>赠金名称</label>
              <input v-model="g.name" placeholder="Free Trial / Activate" />
            </div>
            <div>
              <label>总额/校准余额</label>
              <input v-model.number="g.totalAmount" type="number" step="0.01" />
            </div>
            <div>
              <label>到期日</label>
              <input v-model="g.expiresAt" type="date" />
            </div>
            <div>
              <label>校准起始日</label>
              <input v-model="g.baselineDate" type="date" />
            </div>
            <button class="ghost icon danger" style="margin-top: 18px" aria-label="删除此赠金项" @click="removeGrant(i)"><Icon name="trash" :size="14" /></button>
          </div>
        </div>
      </div>

      <footer>
        <button v-if="isEditing" class="danger" @click="removeAccount">删除此账户</button>
        <span class="grow" />
        <button @click="emit('close')">取消</button>
        <button class="primary" :disabled="saving" @click="save">
          {{ saving ? '正在连接并同步…' : '保存并同步账单' }}
        </button>
      </footer>
    </template>
  </BaseModal>
</template>

<style scoped>
.provider-grid { display: flex; flex-wrap: wrap; gap: 6px; margin-top: 4px; }
.pbtn { display: inline-flex; align-items: center; gap: 6px; padding: 6px 11px; font-size: 12.5px; }
.pbtn.on { border-color: var(--brand); background: var(--brand-soft); color: var(--text-1); }
.pbtn:disabled { opacity: 0.45; cursor: not-allowed; }
.pdot { width: 8px; height: 8px; border-radius: 50%; flex: none; }
.guide { padding: 10px 14px; background: var(--surface-1); border-color: var(--border2); font-size: 12.5px; line-height: 1.6; }
.guide p { margin: 4px 0 0; }
.guide code { background: var(--surface-0); padding: 1px 5px; border-radius: var(--radius-sm); color: var(--brand); }
.sa-status { background: var(--surface-3); border: 1px solid var(--border2); border-radius: var(--radius-md); padding: 7px 10px; font-size: 12.5px; }
.section-box { border-top: 1px solid var(--border); padding-top: 12px; }
.grid4 { display: grid; grid-template-columns: repeat(4, 1fr); gap: 8px; }
.grant-row { padding: 8px 10px; background: var(--surface-1); display: grid; grid-template-columns: 1.4fr 1fr 1fr 1fr auto; gap: 8px; align-items: center; margin-top: 6px; }
</style>
