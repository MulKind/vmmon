import { beforeEach, afterEach, it } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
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
