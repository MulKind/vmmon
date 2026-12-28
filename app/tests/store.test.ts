import { beforeEach, afterEach, it } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { NotificationHub, COOLDOWN_RETENTION_MS } from '../src/main/notifier.ts'
import { buildRedactedExportBundle, parseImportBundle } from '../src/main/coreLogic.ts'
import { store } from '../src/main/store.ts'

const stub = globalThis as { __decryptFails?: boolean }
let dir: string
let file: string
const vm = { id: 'v', name: 'A', kind: 'ssh' as const, host: 'example.invalid', port: 22, username: 'test', authType: 'agent' as const, agentPort: 9527 }
const disk = (path = file) => JSON.parse(readFileSync(path, 'utf8'))
const load = (data: object) => {
  writeFileSync(file, JSON.stringify(data))
  store.load()
}
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'vmmon-store-'))
  process.env.VMMON_TEST_USERDATA = dir
  file = join(dir, 'vmmon-config.json')
  load({ version: 1, vms: [vm] })
})
afterEach(() => {
  stub.__decryptFails = false
  rmSync(dir, { recursive: true, force: true })
})

it('G4: a saved billing alert stays suppressed after reloading the real config, without exporting cooldowns', () => {
  const event = {
    key: 'billing:sample:budget-over', source: 'billing', level: 'warn',
    title: 'Sample', body: 'Sample', cooldownMs: COOLDOWN_RETENTION_MS
  } as const
  const startHub = () => {
    const hub = new NotificationHub()
    hub.loadCooldowns(store.alertCooldowns)
    hub.setCooldownPersistence((entries) => store.setAlertCooldowns(entries))
    return hub
  }
  const now = Date.now()
  assert.equal(startHub().notify(event, { now }), true)
  assert.deepEqual(disk().alertCooldowns, { [event.key]: now })
  store.load()
  const restarted = startHub()
  assert.equal(restarted.notify(event, { now: now + 1000 }), false)
  const bundle = buildRedactedExportBundle(store.settings, store.vms, store.cloudBillingAccounts, 'test')
  assert.doesNotMatch(JSON.stringify(bundle), /alertCooldowns|billing:sample:budget-over/)
  restarted.clearCooldownKey(event.key)
  assert.deepEqual(disk().alertCooldowns, {})
  store.load()
  assert.equal(startHub().notify(event, { now: now + 2000 }), true)
})

it('G4: damaged cooldown data does not invalidate VM records or restore invalid timestamps', () => {
  const now = Date.now()
  for (const alertCooldowns of [null, 'bad', [now], 42]) {
    load({ vms: [vm], alertCooldowns })
    assert.deepEqual(store.alertCooldowns, {})
    assert.equal(store.vms[0].id, vm.id)
  }
  load({ vms: [vm], alertCooldowns: {
    valid: now, expired: now - COOLDOWN_RETENTION_MS, future: now + 86400000, invalid: 'bad', '': now
  } })
  assert.deepEqual(store.alertCooldowns, { valid: now })
  store.setTunnelPort('v|s', 21000)
  assert.deepEqual(disk().alertCooldowns, { valid: now })
})

it('R03: failed writes do not change live references or leak into another save', () => {
  const original = store.getVm('v')
  const settings = store.settings
  store.setTunnelPort('v|a', 21000)
  const before = disk()
  mkdirSync(file + '.tmp')
  assert.throws(() => store.patchVm('v', { name: 'B' }))
  assert.equal(original?.name, 'A')
  assert.throws(() => store.upsertVm({ ...vm, id: 'new' }))
  assert.throws(() => store.setSettings({ ...settings, closeToTray: false }))
  assert.throws(() => store.setBilling({ ...store.billing, projectId: 'example' }))
  assert.throws(() => store.setBillingSummary({} as NonNullable<typeof store.billingSummary>))
  assert.throws(() => store.setTunnelPort('v|b', 21001))
  assert.throws(() => store.deleteVm('v'))
  assert.equal(store.getVm('v'), original)
  assert.equal(store.settings, settings)
  assert.deepEqual(disk(), before)
  rmSync(file + '.tmp', { recursive: true })
  store.setSettings(settings)
  assert.deepEqual(disk(), before)
})

it('R03: a failed replacement retains undecrypted ciphertext', () => {
  stub.__decryptFails = true
  load({ vms: [{ ...vm, password: 'enc:RXRlc3Q=' }] })
  mkdirSync(file + '.tmp')
  assert.throws(() => store.upsertVm({ ...vm, password: 'synthetic' }))
  rmSync(file + '.tmp', { recursive: true })
  store.setTunnelPort('v|a', 21000)
  assert.equal(disk().vms[0].password, 'enc:RXRlc3Q=')
})

const legacy = { billing: { mode: 'bigquery', projectId: 'sample', serviceAccountJson: 'enc:RXRlc3Q=' } }
it('R01: locked legacy migration preserves ciphertext across saves and unlock', () => {
  stub.__decryptFails = true
  load(legacy)
  store.setTunnelPort('v|s', 21000)
  assert.equal(disk().cloudBillingAccounts[0].gcpServiceAccountJson, legacy.billing.serviceAccountJson)
  store.load()
  store.setSettings(store.settings)
  stub.__decryptFails = false
  store.load()
  assert.equal(store.getCloudBillingAccount('gcp-primary')?.gcpServiceAccountJson, 'test')
})

it('R01: even a legacy key without project metadata survives migration', () => {
  stub.__decryptFails = true
  load({ billing: { serviceAccountJson: legacy.billing.serviceAccountJson } })
  store.setSettings(store.settings)
  assert.equal(disk().cloudBillingAccounts[0]?.gcpServiceAccountJson, legacy.billing.serviceAccountJson)
})

it('R01: do not restore a locked key after explicit clear or account change', () => {
  stub.__decryptFails = true
  for (const patch of [{ clearGcpKey: true }, { gcpProjectId: 'another' }, { gcpServiceAccountEmail: 'other@example.invalid' }]) {
    load(legacy)
    store.upsertCloudBillingAccount({ ...store.cloudBillingAccounts[0], ...patch })
    assert.equal(disk().cloudBillingAccounts[0].gcpServiceAccountJson, undefined)
  }
})

it('R02: wrong collection types restore the backup instead of running migration', () => {
  for (const bad of [{ vms: {} }, { cloudBillingAccounts: null }, { cloudBillingAccounts: {} }]) {
    load({ ...legacy, ...bad })
    assert.equal(store.vms[0]?.id, 'v')
    assert.equal(store.cloudBillingAccounts.length, 0)
    assert.equal(disk(file + '.bak').vms[0].id, 'v')
  }
})

it('C4: salvage newer entries, deduplicate damaged copies and keep the backup after save/reload', () => {
  const before = disk(file + '.bak')
  load({ vms: [null, { ...vm, name: 'new' }, { id: 0 }], cloudBillingAccounts: [false, { id: 'good' }] })
  store.load()
  assert.deepEqual(store.vms.map(v => v.name), ['new'])
  assert.deepEqual(store.cloudBillingAccounts.map(a => a.id), ['good'])
  assert.match(store.configWarnings.join(' '), /3/)
  assert.equal(readdirSync(dir).filter(f => f.includes('.corrupt-')).length, 1)
  assert.deepEqual(disk(file + '.bak'), before)
  store.setTunnelPort('v|s', 21000)
  store.load()
  assert.equal(store.vms[0].name, 'new')
  assert.deepEqual(disk(file + '.bak'), before)
  store.setSettings(store.settings)
  store.load()
  assert.equal(disk(file + '.bak').vms[0].name, 'new')
})

it('C4: construction failure retries the backup without carrying locked secrets across attempts', () => {
  stub.__decryptFails = true
  load({ vms: [{ ...vm, password: 'enc:RXRlc3Q=' }], billing: { creditGrants: {} } })
  assert.equal(store.vms[0]?.name, 'A')
  store.setSettings(store.settings)
  assert.equal(disk().vms[0].password, undefined)
  assert.match(store.configWarnings.join(' '), /恢复/)
})

it('E5: load, save and partial imports normalize the same way', () => {
  const malformed = {
    metricsIntervalMs: '', servicesIntervalMs: -1, historyPoints: 99999, alertCooldownMinutes: ' ',
    proxy: { type: 'bad', host: '  example.invalid ', port: 70000 },
    vmAlertRules: { cpuThreshold: '', memThreshold: 4, diskThreshold: 110, enabled: 'false' }
  }
  load({ settings: malformed })
  const clean = store.settings
  assert.equal(clean.metricsIntervalMs, 1000)
  assert.equal(clean.servicesIntervalMs, 2000)
  assert.equal(clean.historyPoints, 3600)
  assert.equal(clean.alertCooldownMinutes, 30)
  assert.equal(clean.proxy.host, 'example.invalid')
  assert.equal(clean.proxy.port, 65535)
  assert.notEqual(clean.proxy.type, 'bad')
  assert.deepEqual(clean.vmAlertRules, {
    enabled: false, cpuThreshold: 90, memThreshold: 10, diskThreshold: 100,
    alertOnOffline: true, alertOnServiceDown: true
  })
  load({})
  const imported = parseImportBundle(JSON.stringify({ schema: 'vmmon-export-v1', settings: malformed }))
  assert.deepEqual(store.setSettings(imported.settings!), clean)
  assert.deepEqual(disk().settings, clean)
  const partial = store.setSettings({ metricsIntervalMs: Infinity, alertCooldownMinutes: 2000 })
  assert.equal(partial.alertCooldownMinutes, 1440)
  assert.equal(partial.metricsIntervalMs, 1000)
  assert.deepEqual(partial.proxy, clean.proxy)
  assert.deepEqual(partial.vmAlertRules, clean.vmAlertRules)
})

it('E3: new installs keep 900 samples, existing preferences survive', () => {
  process.env.VMMON_TEST_USERDATA = join(dir, 'fresh')
  store.load()
  assert.equal(store.settings.historyPoints, 900)
  store.setSettings({ historyPoints: 300 })
  store.load()
  assert.equal(store.settings.historyPoints, 300)
})

// Run actual Vue setup functions with reactive props and controlled IPC, without mounting an Electron window.
import * as vue from 'vue'
import { parse, compileScript } from 'vue/compiler-sfc'
import ts from 'typescript'
import * as ui from '../src/renderer/src/store.ts'

function setupView(name: string, props: Record<string, unknown>, api = {}, overrides = {}) {
  const file = new URL('../src/renderer/src/' + name + '.vue', import.meta.url)
  const { descriptor } = parse(readFileSync(file, 'utf8'), { filename: file.pathname })
  const script = compileScript(descriptor, { id: 'test' })
  const js = ts.transpileModule(script.content, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS }
  }).outputText
  const scope = vue.effectScope()
  const modules: Record<string, unknown> = {
    vue: { ...vue, onMounted() {}, onBeforeUnmount: vue.onScopeDispose },
    '../store': { ...ui, ...overrides },
    'echarts/core': { use() {} }
  }
  const exports: Record<string, any> = {}
  const run = new Function('exports', 'require', 'window', 'localStorage', 'document', js)
  run(exports, (id: string) => modules[id] ?? {}, { api, removeEventListener() {} }, { getItem: () => null }, { removeEventListener() {} })
  const vm = scope.run(() => exports.default.setup(props, { expose() {}, emit() {} }))
  return { vm, stop: () => scope.stop(), template: descriptor.template!.content }
}

it('R09: ignore late successes and errors, skip busy and hidden automatic log requests', async (ctx) => {
  ctx.mock.timers.enable({ apis: ['setInterval'] })
  const props = vue.reactive({ vmId: 'v', svcId: 'a', active: true })
  const calls: ReturnType<typeof Promise.withResolvers<string[]>>[] = []
  const { vm, stop } = setupView('components/ServicePanel', props, {
    logs() {
      const call = Promise.withResolvers<string[]>()
      calls.push(call)
      return call.promise
    }
  })
  ctx.after(stop)
  vm.tab.value = 'logs'
  vm.autoLogs.value = true
  await vue.nextTick()
  props.svcId = 'b'
  await vue.nextTick()
  props.vmId = 'other'
  await vue.nextTick()
  assert.equal(calls.length, 3)
  ctx.mock.timers.tick(3000)
  assert.equal(calls.length, 3)
  calls[2].resolve(['current'])
  await vue.nextTick()
  calls[1].reject(new Error('stale'))
  calls[0].resolve(['old'])
  await vue.nextTick()
  assert.deepEqual(vm.logs.value, ['current'])
  ctx.mock.timers.tick(3000)
  assert.equal(calls.length, 4)
  vm.tab.value = 'settings'
  await vue.nextTick()
  calls[3].resolve(['hidden'])
  ctx.mock.timers.tick(6000)
  assert.equal(calls.length, 4)
  assert.deepEqual(vm.logs.value, ['current'])
})

async function setupStore(extra = {}) {
  const callbacks: Record<string, (...args: any[]) => void> = {}
  const api = new Proxy({
    snapshot: async () => ({ vms: [], statuses: [], services: {}, infos: {}, settings: {} }),
    ...extra
  }, {
    get(target, key: string) {
      if (key in target) return Reflect.get(target, key)
      return (fn: () => void) => { callbacks[key] = fn }
    }
  })
  Object.assign(globalThis, { window: { api } })
  await ui.initStore()
  return callbacks
}

it('R05: repeated server timestamps consume just one history point per VM', async () => {
  const { onMetrics } = await setupStore()
  const sample = { ts: 12, cpu: {}, mem: {}, net: {}, disk_io: {}, load: [] }
  onMetrics('first', sample)
  onMetrics('second', sample)
  onMetrics('first', { ...sample })
  onMetrics('first', { ...sample, ts: 13 })
  assert.deepEqual(ui.state.history.first.map(s => s.t), [12000, 13000])
  assert.equal(ui.state.history.second.length, 1)
})

it('D5: a cached summary does not imply a fresh synchronization', async () => {
  const account = { id: 'example', name: 'Example', provider: 'aws', mode: 'demo' }
  const messages: string[] = []
  for (const refreshed of [false, true]) {
    const { vm, stop } = setupView('components/CloudBillingDialog', { account }, {
      saveCloudBillingAccount: async () => ({ account, summary: { fetchedAt: 42 }, refreshed })
    }, { toast: (message: string) => messages.push(message) })
    await vm.save()
    stop()
  }
  assert.deepEqual(messages, ['已保存', '已保存「Example」并完成同步'])
})

it('E2: forms guard cancel and mask close, including field maps and uncommitted JSON', () => {
  for (const name of ['VmDialog', 'CloudBillingDialog']) {
    const { vm, stop, template } = setupView('components/' + name, {})
    const original = vm.f.name
    assert.equal(vm.isDirty?.value, false)
    vm.f.name = 'changed'
    assert.equal(vm.isDirty.value, true)
    vm.f.name = original
    assert.equal(vm.isDirty.value, false)
    if (name === 'CloudBillingDialog') {
      vm.fieldMap.monthGrossPath = 'cost'
      assert.equal(vm.isDirty.value, true)
      delete vm.fieldMap.monthGrossPath
      vm.jsonDraft.value = '{'
      assert.equal(vm.isDirty.value, true)
    }
    assert.match(template, /<BaseModal[^>]+:dirty="isDirty"/)
    assert.match(template, /@click="requestClose">取消/)
    stop()
  }
})

it('E3: chart selection falls back as configured history shrinks, including sub-minute capacity', async () => {
  await setupStore()
  const settings = ui.state.settings!
  settings.historyPoints = 900
  settings.metricsIntervalMs = 1000
  const { vm, stop } = setupView('views/VmDetail', { vmId: 'v' })
  vm.chartWindowMin.value = 15
  assert.equal(vm.capacityMinutes?.value, 15)
  assert.equal(vm.effectiveWindow.value, 15)
  settings.metricsIntervalMs = 500
  assert.equal(vm.effectiveWindow.value, 5)
  settings.historyPoints = 120
  assert.equal(vm.effectiveWindow.value, 1)
  settings.historyPoints = 60
  assert.equal(vm.effectiveWindow.value, null)
  stop()
})

it('E12: demo-only totals remain available until a real account exists, even before its first refresh', async () => {
  await setupStore()
  const accounts = ui.state.cloudBillingAccounts
  const summaries = ui.state.cloudBillingSummaries
  accounts.push({ id: 'd', mode: 'demo' } as typeof accounts[number])
  summaries.d = { currency: 'USD', monthNetCost: 70 } as typeof summaries[string]
  const billing = setupView('views/BillingView', {})
  const overview = setupView('views/Overview', {})
  const totals = () => overview.vm.multiCloudByCurrency.value
  const rows = () => billing.vm.currencyHeroRows.value
  assert.equal(totals()[0].net, 70)
  assert.equal(rows().length, 1)
  accounts.push({ id: 'r', mode: 'api' } as typeof accounts[number])
  assert.equal(totals().length, 0)
  assert.equal(rows().length, 0)
  summaries.r = { currency: 'USD', monthNetCost: 12 } as typeof summaries[string]
  assert.equal(totals()[0].net, 12)
  assert.equal(rows()[0].items.length, 1)
  assert.equal(rows()[0].items[0].account.id, 'r')
  assert.equal(billing.vm.accounts.value.length, 2)
  overview.stop()
  billing.stop()
})

it('E13: only reset the issues filter when the last issue clears', async () => {
  await setupStore()
  const services = ui.state.services
  const svc = (health: string) => ({ id: 'one', health }) as typeof services[string][number]
  services.v = [svc('down')]
  const { vm, stop } = setupView('views/VmDetail', { vmId: 'v' })
  vm.healthFilter.value = 'issues'
  services.v = [svc('degraded')]
  await vue.nextTick()
  assert.equal(vm.healthFilter.value, 'issues')
  services.v = [svc('healthy')]
  await vue.nextTick()
  assert.equal(vm.healthFilter.value, 'all')
  vm.healthFilter.value = 'stopped'
  services.v = [svc('down')]
  await vue.nextTick()
  services.v = [svc('stopped')]
  await vue.nextTick()
  assert.equal(vm.healthFilter.value, 'stopped')
  stop()
})

it('R04: endpoint reset clears only that VM and invalidates old tab opens, reconnect keeps history', async () => {
  const closed: string[] = []
  const old = Promise.withResolvers<object>()
  const fresh = Promise.withResolvers<object>()
  const pending = [old, fresh]
  const { onVmReset, onStatus } = await setupStore({
    closeTerminal: (id: string) => closed.push(id),
    openService: () => pending.shift()!.promise
  })
  const s = ui.state
  s.tabs = []
  for (const id of ['a', 'b']) {
    s.infos[id] = {} as typeof s.infos[string]
    s.services[id] = []
    s.history[id] = []
    s.metrics[id] = {} as typeof s.metrics[string]
    s.tabs.push({ id, vmId: id, tabType: 'terminal', termId: id } as ui.Tab)
  }
  s.tabs.push({ id: 'popup', vmId: 'a', tabType: 'browser' } as ui.Tab)
  s.activeTab = 'popup'
  onStatus({ vmId: 'a', state: 'connecting' })
  assert.ok(s.history.a)
  assert.equal(s.tabs.length, 3)
  const svc = { id: 'pending' } as typeof s.services[string][number]
  const first = ui.openServiceTab('a', svc)
  assert.equal(typeof onVmReset, 'function')
  onVmReset('a')
  for (const map of [s.infos, s.metrics, s.services, s.history]) {
    assert.equal(map.a, undefined)
    assert.ok(map.b)
  }
  assert.deepEqual(closed, ['a'])
  assert.deepEqual(s.tabs.map(tab => tab.id), ['b'])
  assert.equal(s.activeTab, 'b')
  const second = ui.openServiceTab('a', svc)
  old.resolve({ url: 'old' })
  await first
  assert.equal(s.tabs.length, 1)
  fresh.resolve({ url: 'fresh' })
  await second
  assert.equal(s.tabs[1].url, 'fresh')
})
