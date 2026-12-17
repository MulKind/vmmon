import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import {
  allocateCreditsWaterfall,
  buildDockerExecCommand,
  buildSafeKeyFilename,
  clampTerminalSize,
  compareSemver,
  computeHostFingerprint,
  EXPECTED_AGENT_VERSION,
  extractAllowedGcpConsoleUrl,
  formatValidatedBqTableRef,
  isAgentOutdated,
  isAllowedGcpConsoleUrl,
  isLocalTunnelUrl,
  isSafeHttpUrl,
  isValidContainerId,
  mergeBillingSecrets,
  mergeVmSecrets,
  redactBilling,
  redactVm,
  sanitizeVmHost,
  selectBillingExportTable,
  stripAnsiSequences,
  summarizeCreditGrants,
  TerminalFlowController,
  validateAllowedTokenUri,
  verifyOrPinHostKey
} from '../src/main/coreLogic.ts'
import type { GcpBillingConfig, VmConfig } from '../src/shared/types.ts'

describe('SSH host key TOFU verification', () => {
  it('pins fingerprint on first connection and rejects mismatched key', () => {
    const keyA = Buffer.from('ssh-ed25519-public-key-bytes-A')
    const keyB = Buffer.from('ssh-ed25519-public-key-bytes-B')

    const first = verifyOrPinHostKey(undefined, keyA)
    assert.equal(first.ok, true)
    assert.equal(first.shouldPin, true)
    assert.ok(first.fingerprint.startsWith('SHA256:'))

    const second = verifyOrPinHostKey(first.fingerprint, keyA)
    assert.equal(second.ok, true)
    assert.equal(second.shouldPin, false)

    const mitm = verifyOrPinHostKey(first.fingerprint, keyB)
    assert.equal(mitm.ok, false)
    assert.equal(mitm.fingerprint, computeHostFingerprint(keyB))
  })
})

describe('Credential DTO redaction and secret merging', () => {
  it('strips secrets from VmConfig DTO and preserves existing secrets on partial edit', () => {
    const stored: VmConfig = {
      id: 'vm-1',
      name: 'Prod',
      kind: 'ssh',
      host: '34.87.24.14',
      port: 22,
      username: 'Klind',
      authType: 'password',
      password: 'top-secret-password',
      passphrase: 'key-passphrase',
      agentToken: 'abcd1234token',
      hostFingerprint: 'SHA256:pinned123',
      agentPort: 9527
    }

    const dto = redactVm(stored)
    assert.equal(dto.password, undefined)
    assert.equal(dto.passphrase, undefined)
    assert.equal(dto.agentToken, undefined)
    assert.equal(dto.hasPassword, true)
    assert.equal(dto.hasPassphrase, true)
    assert.equal(dto.hasAgentToken, true)
    assert.equal(dto.hostFingerprint, 'SHA256:pinned123')

    // Renderer sends back edited name without re-typing password
    const merged = mergeVmSecrets({ ...dto, name: 'Prod Renamed' }, stored)
    assert.equal(merged.password, 'top-secret-password')
    assert.equal(merged.agentToken, 'abcd1234token')
    assert.equal(merged.hostFingerprint, 'SHA256:pinned123')
    assert.equal('hasPassword' in merged, false)

    // Changing host automatically clears stale hostFingerprint
    const hostChanged = mergeVmSecrets({ ...dto, host: '35.1.2.3' }, stored)
    assert.equal(hostChanged.hostFingerprint, undefined)

    // Explicit reset via empty string clears hostFingerprint
    const fpReset = mergeVmSecrets({ ...dto, hostFingerprint: '' }, stored)
    assert.equal(fpReset.hostFingerprint, undefined)
  })

  it('strips serviceAccountJson from GcpBillingConfig DTO and preserves it on edit', () => {
    const stored: GcpBillingConfig = {
      mode: 'bigquery',
      serviceAccountJson: '{"client_email":"sa@test.iam.gserviceaccount.com","private_key":"SECRET"}',
      serviceAccountEmail: 'sa@test.iam.gserviceaccount.com',
      projectId: 'my-proj',
      datasetId: 'billing_export',
      currency: 'USD',
      creditGrants: [],
      autoRefreshMinutes: 30
    }

    const dto = redactBilling(stored)
    assert.equal(dto.serviceAccountJson, undefined)
    assert.equal(dto.hasServiceAccountKey, true)

    const merged = mergeBillingSecrets({ ...dto, autoRefreshMinutes: 60 }, stored)
    assert.equal(merged.serviceAccountJson, stored.serviceAccountJson)
    assert.equal('hasServiceAccountKey' in merged, false)
  })
})

describe('URL boundary, host sanitization, and key filename hardening', () => {
  it('allows only http and https URLs', () => {
    assert.equal(isSafeHttpUrl('https://console.cloud.google.com/billing'), true)
    assert.equal(isSafeHttpUrl('http://127.0.0.1:21000/'), true)
    assert.equal(isSafeHttpUrl('file:///C:/Windows/System32/calc.exe'), false)
    assert.equal(isSafeHttpUrl('javascript:alert(1)'), false)
    assert.equal(isSafeHttpUrl('custom-proto://evil'), false)
  })

  it('prevents path traversal and collisions in generated SSH key filenames', () => {
    const f1 = buildSafeKeyFilename('../../etc/passwd', '11111111-2222-3333-4444-555555555555')
    const f2 = buildSafeKeyFilename('../../etc/passwd', '99999999-2222-3333-4444-555555555555')
    assert.ok(!f1.includes('/') && !f1.includes('\\') && !f1.includes('..'))
    assert.notEqual(f1, f2)
  })

  it('sanitizes pasted URLs and user@host:port in VM host field', () => {
    const vm = sanitizeVmHost({
      id: '1',
      name: 't',
      kind: 'ssh',
      host: 'http://alice@34.87.24.14:2222/panel',
      port: 22,
      username: '',
      authType: 'key',
      agentPort: 9527
    })
    assert.equal(vm.host, '34.87.24.14')
    assert.equal(vm.username, 'alice')
    assert.equal(vm.port, 2222)
  })
})

describe('Strict billing export table matching & waterfall credit allocation', () => {
  it('rejects mismatched or ambiguous billing export tables', () => {
    const tables = [
      'gcp_billing_export_v1_01AAAA_BBBBBB_CCCCCC',
      'gcp_billing_export_v1_01DDDD_EEEEEE_FFFFFF'
    ]
    // Ambiguous multi-account dataset without explicit account ID must throw
    assert.throws(() => selectBillingExportTable(tables), /多个不同结算账户/)

    // Non-existent preferred account ID must throw instead of falling back to first table
    assert.throws(() => selectBillingExportTable(tables, undefined, '019999-888888-777777'), /未找到与结算账户/)

    // Conflict between explicit tableId and preferredBillingId must throw
    assert.throws(
      () => selectBillingExportTable(tables, 'gcp_billing_export_v1_01AAAA_BBBBBB_CCCCCC', '01DDDD-EEEEEE-FFFFFF'),
      /冲突/
    )

    // Exact match succeeds
    assert.equal(
      selectBillingExportTable(tables, undefined, '01DDDD-EEEEEE-FFFFFF'),
      'gcp_billing_export_v1_01DDDD_EEEEEE_FFFFFF'
    )
  })

  it('allocates promo credits in waterfall order without double-counting and preserves real used amount on expired grants', () => {
    const slices = [
      { creditName: 'Free Trial', usageDate: '2024-06-10', appliedAmount: 15 },
      { creditName: 'Free Trial', usageDate: '2026-11-10', appliedAmount: 80 },
      { creditName: 'Free Trial', usageDate: '2026-11-15', appliedAmount: 40 }
    ]
    const breakdown = allocateCreditsWaterfall(
      [
        { id: 'g1', name: 'Grant 1', totalAmount: 100, baselineDate: '2026-11-01', expiresAt: '2027-01-01' },
        { id: 'g2', name: 'Grant 2', totalAmount: 150, baselineDate: '2026-11-01', expiresAt: '2027-06-01' },
        { id: 'g3', name: 'Expired Grant', totalAmount: 300, expiresAt: '2025-01-01' }
      ],
      slices,
      '2026-11-25'
    )

    // Active grants split $120 in Nov 2026: $100 on g1 + $20 on g2
    assert.equal(breakdown[0].used, 100)
    assert.equal(breakdown[0].remaining, 0)
    assert.equal(breakdown[0].expired, false)
    assert.equal(breakdown[1].used, 20)
    assert.equal(breakdown[1].remaining, 130)
    assert.equal(breakdown[1].expired, false)

    // Expired $300 grant only actually used $15 before 2025-01-01 (must NOT inflate used to $300)
    assert.equal(breakdown[2].used, 15)
    assert.equal(breakdown[2].remaining, 0)
    assert.equal(breakdown[2].expired, true)

    const summary = summarizeCreditGrants(breakdown, slices)
    assert.equal(summary.totalCreditGranted, 550)
    assert.equal(summary.totalCreditUsed, 135)
    assert.equal(summary.totalCreditRemaining, 130)
  })

  it('strictly validates BigQuery SQL identifiers and OAuth2 token_uri', () => {
    assert.equal(
      formatValidatedBqTableRef('my-gcp-project-123', 'billing_export', 'gcp_billing_export_v1_01AA_BB_CC'),
      '`my-gcp-project-123.billing_export.gcp_billing_export_v1_01AA_BB_CC`'
    )
    assert.throws(() => formatValidatedBqTableRef('proj` OR 1=1--', 'billing_export', 'tbl'), /Project ID 格式不合法/)
    assert.throws(() => formatValidatedBqTableRef('my-proj', 'billing-export', 'tbl'), /Dataset 名称 格式不合法/)
    assert.throws(() => formatValidatedBqTableRef('my-proj', 'billing_export', 'tbl;DROP'), /表名 格式不合法/)

    assert.equal(validateAllowedTokenUri(undefined), 'https://oauth2.googleapis.com/token')
    assert.equal(validateAllowedTokenUri('https://oauth2.googleapis.com/token'), 'https://oauth2.googleapis.com/token')
    assert.throws(() => validateAllowedTokenUri('https://evil.example.com/token'), /不受信任的服务账号 token_uri/)
    assert.throws(() => validateAllowedTokenUri('http://oauth2.googleapis.com/token'), /不受信任的服务账号 token_uri/)
    assert.throws(() => validateAllowedTokenUri('https://oauth2.googleapis.com:8443/token'), /不受信任的服务账号 token_uri/)
  })
})

describe('Console session origin whitelist, tunnel indicator, and ANSI stripping', () => {
  it('allows only Google Cloud Console URLs into authenticated console session', () => {
    assert.equal(isAllowedGcpConsoleUrl('https://console.cloud.google.com/billing'), true)
    assert.equal(isAllowedGcpConsoleUrl('https://console.developers.google.com/apis/api/cloudbilling.googleapis.com'), true)
    assert.equal(isAllowedGcpConsoleUrl('http://console.cloud.google.com/billing'), false)
    assert.equal(isAllowedGcpConsoleUrl('https://console.cloud.google.com.evil.org/billing'), false)

    assert.equal(
      extractAllowedGcpConsoleUrl('请访问 https://console.developers.google.com/apis/api/cloudbilling.googleapis.com/overview?project=123）。'),
      'https://console.developers.google.com/apis/api/cloudbilling.googleapis.com/overview?project=123'
    )
    assert.equal(extractAllowedGcpConsoleUrl('恶意链接 https://attacker.example/phish'), null)
  })

  it('prevents query-string spoofing on local SSH tunnel lock indicator', () => {
    assert.equal(isLocalTunnelUrl('http://127.0.0.1:21005/admin'), true)
    assert.equal(isLocalTunnelUrl('https://localhost:9443/'), true)
    assert.equal(isLocalTunnelUrl('https://evil.example.com/login?next=127.0.0.1'), false)
    assert.equal(isLocalTunnelUrl('javascript:127.0.0.1'), false)
  })

  it('strips ANSI CSI/OSC escape sequences from untrusted error strings', () => {
    const dirty = 'Auth failed: \x1b[31m\x1b[2J\x1b]0;pwned-title\x07bad\x00key'
    assert.equal(stripAnsiSequences(dirty), 'Auth failed: badkey')
  })
})

describe('Interactive SSH terminal validation and flow control', () => {
  it('clamps terminal dimensions and ignores zero/invalid sizes', () => {
    assert.deepEqual(clampTerminalSize(0, 0), { cols: 100, rows: 30 })
    assert.deepEqual(clampTerminalSize(10, 2), { cols: 20, rows: 5 })
    assert.deepEqual(clampTerminalSize(999, 999), { cols: 500, rows: 200 })
    assert.deepEqual(clampTerminalSize(120, 40), { cols: 120, rows: 40 })
  })

  it('validates hex container IDs and rejects command injection', () => {
    assert.equal(isValidContainerId('8aae34255309'), true)
    assert.equal(isValidContainerId('8aae34255309abcdef0123456789abcdef0123456789abcdef0123456789abcd'), true)
    assert.equal(isValidContainerId('abc; rm -rf /'), false)
    assert.equal(isValidContainerId('my-container'), false)
    assert.throws(() => buildDockerExecCommand('8aae34255309; id'), /无效的容器 ID/)
    const cmd = buildDockerExecCommand('8aae34255309')
    assert.ok(cmd.includes('exec -it 8aae34255309'))
    assert.ok(cmd.includes('sudo -n docker'))
  })

  it('pauses at high-water mark and resumes at low-water mark on ACK', () => {
    const fc = new TerminalFlowController(100_000, 50_000)
    assert.equal(fc.onEmit(60_000), false)
    assert.equal(fc.paused, false)
    assert.equal(fc.onEmit(45_000), true) // 105_000 >= 100_000 -> pause
    assert.equal(fc.paused, true)
    assert.equal(fc.onEmit(10_000), false) // already paused
    assert.equal(fc.onAck(50_000), false) // 65_000 > 50_000 -> stay paused
    assert.equal(fc.paused, true)
    assert.equal(fc.onAck(20_000), true) // 45_000 <= 50_000 -> resume
    assert.equal(fc.paused, false)
  })
})

describe('Agent version negotiation & semver comparison', () => {
  it('detects outdated remote agent versions and ignores demo or newer versions', () => {
    assert.equal(compareSemver('0.1.0', '0.3.3'), -1)
    assert.equal(compareSemver('0.3.3', '0.3.3'), 0)
    assert.equal(compareSemver('0.4.0', '0.3.3'), 1)
    assert.equal(compareSemver('v1.0.0', '0.3.3'), 1)

    assert.equal(isAgentOutdated('0.1.0', EXPECTED_AGENT_VERSION), true)
    assert.equal(isAgentOutdated('0.3.2', EXPECTED_AGENT_VERSION), true)
    assert.equal(isAgentOutdated(EXPECTED_AGENT_VERSION, EXPECTED_AGENT_VERSION), false)
    assert.equal(isAgentOutdated('0.3.3-demo', EXPECTED_AGENT_VERSION), false)
    assert.equal(isAgentOutdated('1.0.0', EXPECTED_AGENT_VERSION), false)
    assert.equal(isAgentOutdated(undefined, EXPECTED_AGENT_VERSION), false)
  })
})
