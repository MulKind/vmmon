<script setup lang="ts">
import { computed } from 'vue'
import type { CloudBillingAccount, CloudBillingSummary } from '@shared/types'
import { fmtMoney } from '../util'

export interface CurrencyHeroRow {
  currency: string
  items: { account: CloudBillingAccount; summary: CloudBillingSummary }[]
}

const props = defineProps<{ row: CurrencyHeroRow }>()

const totals = computed(() => {
  let gross = 0
  let net = 0
  let deduction = 0
  let credit = 0
  let cash = 0
  for (const { summary: s } of props.row.items) {
    gross += Math.max(0, s.monthGrossCost || 0)
    net += s.monthNetCost || 0
    deduction += Math.max(0, (s.monthPromoDeduction || 0) + (s.monthOtherDiscounts || 0))
    credit += Math.max(0, s.totalCreditRemaining || 0)
    cash += Math.max(0, s.cashBalance || 0)
  }
  return { gross, net, deduction, credit, cash }
})

/** Tightest (highest pct) budgeted account in this currency — never averaged. */
const tightestBudget = computed(() => {
  let best: { account: CloudBillingAccount; pct: number; budget: number; level: 'ok' | 'warn' | 'over' } | null = null
  for (const { account, summary: s } of props.row.items) {
    const b = s.budgetStatus
    if (!b) continue
    if (!best || b.pct > best.pct) {
      best = { account, pct: b.pct, budget: b.budget, level: b.level }
    }
  }
  return best
})

/** Earliest credit runway across accounts in this currency. */
const earliestRunway = computed(() => {
  let best: { account: CloudBillingAccount; days: number } | null = null
  for (const { account, summary: s } of props.row.items) {
    if (s.estimatedRunwayDays == null) continue
    if (!best || s.estimatedRunwayDays < best.days) {
      best = { account, days: s.estimatedRunwayDays }
    }
  }
  return best
})

const budgetColor = computed(() => {
  const b = tightestBudget.value
  if (!b) return 'var(--text-3)'
  if (b.level === 'over') return 'var(--danger)'
  if (b.level === 'warn') return 'var(--warn)'
  return 'var(--text-1)'
})

const runwayColor = computed(() => {
  const r = earliestRunway.value
  if (!r) return 'var(--text-3)'
  if (r.days <= 7) return 'var(--danger)'
  if (r.days <= 21) return 'var(--warn)'
  return 'var(--text-1)'
})
</script>

<template>
  <div class="hero-row card num">
    <!-- Col 1: Net Payable -->
    <div class="hero-cell primary-cell">
      <div class="cell-top">
        <span class="cell-k">本月净应付</span>
        <span class="cur-pill mono">{{ row.currency }}</span>
      </div>
      <div class="hero-val display-num">
        {{ fmtMoney(totals.net, row.currency) }}
      </div>
      <div class="cell-sub ellipsis">
        原始 {{ fmtMoney(totals.gross, row.currency) }}
        <template v-if="totals.deduction > 0"> · 抵扣 -{{ fmtMoney(totals.deduction, row.currency) }}</template>
        <template v-if="totals.cash > 0"> · 现金余额 {{ fmtMoney(totals.cash, row.currency) }}</template>
      </div>
    </div>

    <!-- Col 2: Tightest Budget -->
    <div class="hero-cell">
      <div class="cell-top">
        <span class="cell-k">月度预算</span>
        <span v-if="tightestBudget && row.items.length > 1" class="cell-tag ellipsis">
          {{ tightestBudget.account.name }}
        </span>
      </div>
      <template v-if="tightestBudget">
        <div class="hero-val display-num" :style="{ color: budgetColor }">
          {{ tightestBudget.pct }}<span class="hero-u">%</span>
          <span v-if="tightestBudget.level === 'over'" class="state-txt bad">超支</span>
          <span v-else-if="tightestBudget.level === 'warn'" class="state-txt warn">预警</span>
        </div>
        <div class="bar b-bar">
          <i
            :style="{
              width: Math.min(100, tightestBudget.pct) + '%',
              background:
                tightestBudget.level === 'over'
                  ? 'var(--danger)'
                  : tightestBudget.level === 'warn'
                    ? 'var(--warn)'
                    : 'var(--meter)'
            }"
          />
        </div>
        <div class="cell-sub ellipsis">
          预算 {{ fmtMoney(tightestBudget.budget, row.currency) }}
        </div>
      </template>
      <template v-else>
        <div class="hero-val display-num dim">—</div>
        <div class="cell-sub dim">未设置月度预算</div>
      </template>
    </div>

    <!-- Col 3: Credit Runway -->
    <div class="hero-cell">
      <div class="cell-top">
        <span class="cell-k">赠金预计可用</span>
        <span v-if="earliestRunway && row.items.length > 1" class="cell-tag ellipsis">
          {{ earliestRunway.account.name }}
        </span>
      </div>
      <div class="hero-val display-num" :style="{ color: runwayColor }">
        <template v-if="earliestRunway">
          {{ earliestRunway.days }}<span class="hero-u">天</span>
        </template>
        <template v-else>—</template>
      </div>
      <div class="cell-sub ellipsis">
        <template v-if="totals.credit > 0">
          剩余赠金/券 {{ fmtMoney(totals.credit, row.currency) }}
        </template>
        <template v-else>无可用赠金余额</template>
      </div>
    </div>
  </div>
</template>

<style scoped>
.hero-row {
  display: grid;
  grid-template-columns: 1.45fr 1fr 1fr;
  overflow: hidden;
}

.hero-cell {
  padding: 16px 20px;
  display: flex;
  flex-direction: column;
  gap: 8px;
  border-right: 1px solid var(--border);
  min-width: 0;
}

.hero-cell:last-child {
  border-right: 0;
}

.cell-top {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}

.cell-k {
  font-size: var(--fs-xs);
  font-weight: 600;
  letter-spacing: 0.04em;
  text-transform: uppercase;
  color: var(--text-3);
}

.cur-pill {
  font-size: var(--fs-xs);
  font-weight: 600;
  color: var(--text-2);
  background: var(--surface-3);
  border: 1px solid var(--border2);
  border-radius: var(--radius-sm);
  padding: 0 6px;
  line-height: 18px;
}

.cell-tag {
  font-size: var(--fs-xs);
  color: var(--text-3);
  max-width: 140px;
}

.hero-val {
  font-size: var(--fs-hero);
  font-weight: 600;
  line-height: 1;
  color: var(--text-1);
  display: flex;
  align-items: baseline;
  gap: 4px;
}

.hero-u {
  font-family: var(--font-sans);
  font-size: var(--fs-base);
  font-weight: 400;
  color: var(--text-3);
}

.state-txt {
  font-family: var(--font-sans);
  font-size: var(--fs-xs);
  font-weight: 500;
  margin-left: 4px;
}

.state-txt.bad {
  color: var(--danger);
}

.state-txt.warn {
  color: var(--warn);
}

.b-bar {
  height: 4px;
}

.cell-sub {
  font-size: var(--fs-sm);
  color: var(--text-2);
}

@media (max-width: 820px) {
  .hero-row {
    grid-template-columns: 1fr;
  }
  .hero-cell {
    border-right: 0;
    border-bottom: 1px solid var(--border);
  }
  .hero-cell:last-child {
    border-bottom: 0;
  }
}
</style>
