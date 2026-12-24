<script setup lang="ts">
import type { BudgetAlertItem, CloudBillingAccount, CloudBillingSummary, CloudProvider } from '@shared/types'
import { fmtMoney } from '../util'
import Icon from './Icon.vue'

const props = defineProps<{
  accounts: CloudBillingAccount[]
  summaries: Record<string, CloudBillingSummary>
  alerts: BudgetAlertItem[]
  providerMeta: Record<CloudProvider, { name: string; short: string; color: string }>
}>()

const emit = defineEmits<{
  select: [accountId: string]
  refresh: [account: CloudBillingAccount]
  edit: [account: CloudBillingAccount]
}>()

/** Custom providers carry their own vendor name and color on the account. */
function metaOf(acc: CloudBillingAccount): { name: string; short: string; color: string } {
  const base = props.providerMeta[acc.provider]
  if (acc.provider !== 'custom') return base
  const vendor = acc.customProviderName || base.name
  return {
    name: vendor,
    // The account name defaults to the vendor name; don't print it twice
    short: vendor === acc.name ? '' : acc.customProviderName || base.short,
    color: acc.customProviderColor || base.color
  }
}

function hasAlert(alerts: BudgetAlertItem[], id: string): 'critical' | 'warn' | null {
  const list = alerts.filter((a) => a.accountId === id)
  if (!list.length) return null
  return list.some((a) => a.level === 'critical') ? 'critical' : 'warn'
}
</script>

<template>
  <div class="acct-tbl-wrap card num">
    <table class="acct-tbl">
      <thead>
        <tr>
          <th>账户</th>
          <th class="r">本月净应付</th>
          <th class="r">原始消费</th>
          <th class="r">可用赠金/券</th>
          <th class="r">现金余额</th>
          <th class="r" style="width: 150px">月度预算</th>
          <th class="r" style="width: 86px" />
        </tr>
      </thead>
      <tbody>
        <tr
          v-for="acc in accounts"
          :key="acc.id"
          tabindex="0"
          @click="emit('select', acc.id)"
          @keydown.enter.self="emit('select', acc.id)"
          @keydown.space.self.prevent="emit('select', acc.id)"
        >
          <td>
            <div class="acct-cell">
              <span class="pdot" :style="{ background: metaOf(acc).color }" :title="metaOf(acc).name" />
              <span class="acct-name ellipsis">{{ acc.name }}</span>
              <span v-if="metaOf(acc).short" class="dim mono prov-tag">{{ metaOf(acc).short }}</span>
              <span v-if="acc.mode === 'demo'" class="badge demo">演示</span>
              <span
                v-if="hasAlert(alerts, acc.id)"
                class="alert-dot"
                :class="hasAlert(alerts, acc.id)"
                :title="hasAlert(alerts, acc.id) === 'critical' ? '预算超支' : '预算预警或余量偏低'"
              />
            </div>
          </td>

          <template v-if="summaries[acc.id]">
            <td class="r net-val display-num">
              {{ fmtMoney(summaries[acc.id].monthNetCost, summaries[acc.id].currency) }}
            </td>
            <td class="r muted">
              {{ fmtMoney(summaries[acc.id].monthGrossCost, summaries[acc.id].currency) }}
            </td>
            <td class="r muted">
              {{ fmtMoney(summaries[acc.id].totalCreditRemaining, summaries[acc.id].currency) }}
            </td>
            <td class="r muted">
              {{ summaries[acc.id].cashBalance != null ? fmtMoney(summaries[acc.id].cashBalance, summaries[acc.id].currency) : '—' }}
            </td>
            <td class="r">
              <div v-if="summaries[acc.id].budgetStatus" class="b-cell">
                <div class="bar b-mini">
                  <i
                    :style="{
                      width: Math.min(100, summaries[acc.id].budgetStatus!.pct) + '%',
                      background:
                        summaries[acc.id].budgetStatus!.level === 'over'
                          ? 'var(--danger)'
                          : summaries[acc.id].budgetStatus!.level === 'warn'
                            ? 'var(--warn)'
                            : 'var(--meter)'
                    }"
                  />
                </div>
                <span
                  class="b-pct"
                  :style="{
                    color:
                      summaries[acc.id].budgetStatus!.level === 'over'
                        ? 'var(--danger)'
                        : summaries[acc.id].budgetStatus!.level === 'warn'
                          ? 'var(--warn)'
                          : 'var(--text-2)'
                  }"
                >
                  {{ summaries[acc.id].budgetStatus!.pct }}%
                </span>
              </div>
              <span v-else class="dim">—</span>
            </td>
          </template>
          <template v-else>
            <td colspan="5" class="dim">尚未拉取账单数据</td>
          </template>

          <td class="r" @click.stop>
            <div class="row-acts">
              <button class="ghost icon sm" title="刷新" aria-label="刷新账单" @click="emit('refresh', acc)">
                <Icon name="refresh" :size="13" />
              </button>
              <button class="ghost icon sm" title="配置" aria-label="配置账户" @click="emit('edit', acc)">
                <Icon name="settings" :size="13" />
              </button>
              <Icon name="chevron-right" :size="14" class="dim row-go" />
            </div>
          </td>
        </tr>
      </tbody>
    </table>
  </div>
</template>

<style scoped>
.acct-tbl-wrap {
  overflow-x: auto;
}

.acct-tbl {
  width: 100%;
  border-collapse: collapse;
  font-size: var(--fs-base);
}

.acct-tbl th {
  text-align: left;
  font-size: var(--fs-xs);
  font-weight: 500;
  color: var(--text-3);
  padding: 0 14px;
  height: 32px;
  border-bottom: 1px solid var(--border);
  background: var(--surface-1);
  white-space: nowrap;
}

.acct-tbl tbody tr {
  height: 44px;
  border-bottom: 1px solid var(--border);
  cursor: pointer;
  transition: background var(--dur-fast) var(--ease-out);
}

.acct-tbl tbody tr:last-child {
  border-bottom: 0;
}

.acct-tbl tbody tr:hover {
  background: var(--surface-3);
}

.acct-tbl tbody tr:focus-visible {
  outline: 2px solid var(--brand);
  outline-offset: -2px;
}

.acct-tbl td {
  padding: 0 14px;
  white-space: nowrap;
}

.r {
  text-align: right;
}

.acct-cell {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
}

.pdot {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  flex: none;
}

.acct-name {
  font-weight: 500;
  color: var(--text-1);
}

.prov-tag {
  font-size: var(--fs-xs);
}

.alert-dot {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  flex: none;
}

.alert-dot.critical {
  background: var(--danger);
}

.alert-dot.warn {
  background: var(--warn);
}

.net-val {
  font-weight: 600;
  color: var(--text-1);
}

.b-cell {
  display: inline-flex;
  align-items: center;
  justify-content: flex-end;
  gap: 8px;
}

.b-mini {
  width: 64px;
  height: 4px;
}

.b-pct {
  min-width: 38px;
  text-align: right;
  font-size: var(--fs-sm);
  font-weight: 500;
}

.row-acts {
  display: inline-flex;
  align-items: center;
  justify-content: flex-end;
  gap: 2px;
}

.row-acts button {
  opacity: 0;
  transition: opacity var(--dur-fast) var(--ease-out);
}

.acct-tbl tbody tr:hover .row-acts button,
.acct-tbl tbody tr:focus-within .row-acts button {
  opacity: 1;
}

.row-go {
  margin-left: 2px;
}
</style>
