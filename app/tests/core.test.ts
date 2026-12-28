import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import {
  allocateCreditsWaterfall,
  buildDockerExecCommand,
  buildExecRelayCommand,
  buildRedactedExportBundle,
  buildSafeKeyFilename,
  clampBillingRefreshMinutes,
  clampTerminalSize,
  compareSemver,
  computeEarliestActiveExpiry,
  computeHostFingerprint,
  evaluateServiceAlerts,
  evaluateVmMetricAlerts,
  EXEC_RELAY_PYTHON_SCRIPT,
  EXPECTED_AGENT_VERSION,
  extractAllowedGcpConsoleUrl,
  formatValidatedBqTableRef,
  isAgentOutdated,
  isAllowedGcpConsoleSessionUrl,
  isAllowedGcpConsoleUrl,
  isLocalTunnelUrl,
  isLoopbackHost,
  isSafeHttpUrl,
  isValidContainerId,
  MAX_BILLING_REFRESH_MINUTES,
  mergeBillingSecrets,
  mergeVmSecrets,
  normalizeCustomProvider,
  parseImportBundle,
  readJsonPath,
  redactBilling,
  redactVm,
  sanitizeVmHost,
  scaleMoneyValue,
  selectBillingExportTable,
  shouldFallbackToExecRelay,
  stripAnsiSequences,
  summarizeCreditGrants,
  TerminalFlowController,
  validateAllowedTokenUri,
  validateExecRelayTarget,
  verifyOrPinHostKey
} from '../src/main/coreLogic.ts'
import type {
  CloudBillingAccount,
  CloudBillingSummary,
  GcpBillingConfig,
  Metrics,
  Service,
  Settings,
  VmConfig
} from '../src/shared/types.ts'
import {
  aggregateMultiCloudByCurrency,
  computeBudgetStatus,
  evaluateBillingAlerts,
  mergeCloudBillingSecrets,
  redactCloudBillingAccount,
  signAliyunAcs3,
  signAwsV4,
  signHuaweiSdkHmac,
  signTencentTc3
} from '../src/main/cloudSigners.ts'
import { SshSession } from '../src/main/ssh.ts'
import { AgentClient } from '../src/main/agent.ts'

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

    // H-02: Changing host, port, or username clears stale hostFingerprint AND blocks secret inheritance
    const hostChanged = mergeVmSecrets({ ...dto, host: '35.1.2.3' }, stored)
    assert.equal(hostChanged.hostFingerprint, undefined)
    assert.equal(hostChanged.password, undefined)
    assert.equal(hostChanged.passphrase, undefined)
    assert.equal(hostChanged.agentToken, undefined)

    const portChanged = mergeVmSecrets({ ...dto, port: 2222, hostFingerprint: undefined }, stored)
    assert.equal(portChanged.hostFingerprint, undefined)
    assert.equal(portChanged.password, undefined)
    assert.equal(portChanged.passphrase, undefined)
    assert.equal(portChanged.agentToken, undefined)

    const userChanged = mergeVmSecrets({ ...dto, username: 'otheruser' }, stored)
    assert.equal(userChanged.hostFingerprint, undefined)
    assert.equal(userChanged.password, undefined)
    assert.equal(userChanged.passphrase, undefined)
    assert.equal(userChanged.agentToken, undefined)

    // Explicit new credentials on a changed endpoint are accepted
    const hostWithNewPass = mergeVmSecrets({ ...dto, host: '35.1.2.3', password: 'new-host-password' }, stored)
    assert.equal(hostWithNewPass.password, 'new-host-password')
    assert.equal(hostWithNewPass.agentToken, undefined)

    // Explicit reset via empty string clears hostFingerprint while keeping secrets on same endpoint
    const fpReset = mergeVmSecrets({ ...dto, hostFingerprint: '' }, stored)
    assert.equal(fpReset.hostFingerprint, undefined)
    assert.equal(fpReset.password, 'top-secret-password')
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

describe('Multi-cloud request signers, redaction, budget alerts & currency aggregation', () => {
  it('produces valid deterministic AWS SigV4, Aliyun ACS3, and Tencent TC3 signatures', () => {
    const fixedDate = new Date('2026-12-17T10:00:00.000Z')

    const awsHeaders = signAwsV4({
      method: 'POST',
      host: 'ce.us-east-1.amazonaws.com',
      service: 'ce',
      region: 'us-east-1',
      accessKeyId: 'AKIAIOSFODNN7EXAMPLE',
      secretAccessKey: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY',
      body: '{"Granularity":"DAILY"}',
      extraHeaders: {
        'Content-Type': 'application/x-amz-json-1.1',
        'X-Amz-Target': 'AWSInsightsIndexService.GetCostAndUsage'
      },
      now: fixedDate
    })
    assert.equal(awsHeaders['X-Amz-Date'], '20261217T100000Z')
    assert.match(
      awsHeaders.Authorization,
      /^AWS4-HMAC-SHA256 Credential=AKIAIOSFODNN7EXAMPLE\/20261217\/us-east-1\/ce\/aws4_request, SignedHeaders=content-type;host;x-amz-content-sha256;x-amz-date;x-amz-target, Signature=[0-9a-f]{64}$/
    )

    const ali = signAliyunAcs3({
      host: 'business.aliyuncs.com',
      action: 'QueryBillOverview',
      version: '2017-12-14',
      accessKeyId: 'LTAI5tExampleKeyId',
      accessKeySecret: 'ExampleAliyunSecret',
      query: { BillingCycle: '2026-12', ZParam: 'a b' },
      now: fixedDate,
      nonce: 'nonce-1234'
    })
    assert.equal(ali.queryString, 'BillingCycle=2026-12&ZParam=a%20b')
    assert.equal(ali.headers['x-acs-date'], '2026-12-17T10:00:00Z')
    assert.match(
      ali.headers.Authorization,
      /^ACS3-HMAC-SHA256 Credential=LTAI5tExampleKeyId,SignedHeaders=host;x-acs-action;x-acs-content-sha256;x-acs-date;x-acs-signature-nonce;x-acs-version,Signature=[0-9a-f]{64}$/
    )

    const tc = signTencentTc3({
      host: 'billing.tencentcloudapi.com',
      service: 'billing',
      action: 'DescribeAccountBalance',
      version: '2018-07-09',
      secretId: 'AKIDExample',
      secretKey: 'ExampleTencentSecret',
      payload: '{}',
      timestampSec: 1797501600
    })
    assert.equal(tc['X-TC-Action'], 'DescribeAccountBalance')
    assert.match(
      tc.Authorization,
      /^TC3-HMAC-SHA256 Credential=AKIDExample\/2026-12-17\/billing\/tc3_request, SignedHeaders=content-type;host;x-tc-action, Signature=[0-9a-f]{64}$/
    )

    const hw = signHuaweiSdkHmac({
      method: 'GET',
      host: 'bss.myhuaweicloud.com',
      path: '/v2/promotions/benefits/coupons',
      query: { status: '1', limit: '100' },
      accessKey: 'HWAKEXAMPLE123',
      secretKey: 'HWSKEXAMPLE456',
      now: fixedDate
    })
    assert.equal(hw.queryString, 'limit=100&status=1')
    assert.equal(hw.headers['X-Sdk-Date'], '20261217T100000Z')
    assert.match(
      hw.headers.Authorization,
      /^SDK-HMAC-SHA256 Access=HWAKEXAMPLE123, SignedHeaders=content-type;host;x-sdk-date, Signature=[0-9a-f]{64}$/
    )
  })

  it('redacts all 6 cloud provider secrets over IPC and preserves them on partial edit', () => {
    const stored: CloudBillingAccount = {
      id: 'aws-1',
      name: 'AWS Prod',
      provider: 'aws',
      mode: 'api',
      currency: 'USD',
      autoRefreshMinutes: 720,
      creditGrants: [],
      awsAccessKeyId: 'AKIA123',
      awsSecretAccessKey: 'SUPER_SECRET_AWS_KEY',
      huaweiAccessKey: 'HWAK123',
      huaweiSecretKey: 'SUPER_SECRET_HW_KEY'
    }
    const dto = redactCloudBillingAccount(stored)
    assert.equal(dto.awsSecretAccessKey, undefined)
    assert.equal(dto.hasAwsSecret, true)
    assert.equal(dto.huaweiSecretKey, undefined)
    assert.equal(dto.hasHuaweiSecret, true)

    const merged = mergeCloudBillingSecrets({ ...dto, monthlyBudget: 50 }, stored)
    assert.equal(merged.awsSecretAccessKey, 'SUPER_SECRET_AWS_KEY')
    assert.equal(merged.huaweiSecretKey, 'SUPER_SECRET_HW_KEY')
    assert.equal(merged.monthlyBudget, 50)
    assert.equal('hasAwsSecret' in merged, false)
    assert.equal('hasHuaweiSecret' in merged, false)
  })

  it('evaluates budget over/warn/low-credit/expiring alerts and groups totals strictly by currency', () => {
    const accAws: CloudBillingAccount = {
      id: 'aws-1',
      name: 'AWS Prod',
      provider: 'aws',
      mode: 'api',
      currency: 'USD',
      monthlyBudget: 20,
      budgetAlertPct: 80,
      creditLowThreshold: 10,
      autoRefreshMinutes: 720,
      creditGrants: []
    }
    const baseSummary = (overrides: Partial<CloudBillingSummary>): CloudBillingSummary => ({
      accountId: 'aws-1',
      accountName: 'AWS Prod',
      provider: 'aws',
      fetchedAt: Date.now(),
      mode: 'bigquery',
      currency: 'USD',
      invoiceMonth: '202612',
      account: null,
      accounts: [],
      monthGrossCost: 24,
      monthPromoDeduction: 0,
      monthOtherDiscounts: 0,
      monthNetCost: 24,
      prevMonthGrossCost: 15,
      prevMonthNetCost: 15,
      totalCreditGranted: 10,
      totalCreditUsed: 5,
      totalCreditRemaining: 5,
      cashBalance: null,
      earliestExpiry: '2026-12-20',
      dailyBurnRate7d: 1,
      estimatedRunwayDays: 5,
      grantsBreakdown: [],
      discoveredCredits: [],
      dailyTrend: [],
      byService: [],
      byProject: [],
      topSkus: [],
      warnings: [],
      ...overrides
    })

    const sAws = baseSummary({ budgetStatus: computeBudgetStatus(accAws, 24) })
    assert.equal(sAws.budgetStatus?.level, 'over')
    assert.equal(sAws.budgetStatus?.pct, 120)

    const alerts = evaluateBillingAlerts(accAws, sAws, Date.parse('2026-12-17T10:00:00Z'))
    assert.ok(alerts.some((a) => a.kind === 'budget-over' && a.level === 'critical'))
    assert.ok(alerts.some((a) => a.kind === 'credit-low'))
    assert.ok(alerts.some((a) => a.kind === 'credit-expiring'))

    const sAli = baseSummary({
      accountId: 'ali-1',
      accountName: '阿里云',
      provider: 'aliyun',
      currency: 'CNY',
      monthGrossCost: 120,
      monthNetCost: 80,
      totalCreditRemaining: 50,
      cashBalance: 200,
      budgetStatus: { budget: 300, used: 120, pct: 40, level: 'ok' }
    })

    const grouped = aggregateMultiCloudByCurrency([sAws, sAli])
    assert.equal(grouped.length, 2)
    assert.equal(grouped[0].currency, 'CNY')
    assert.equal(grouped[0].monthGrossCost, 120)
    assert.equal(grouped[0].totalCashBalance, 200)
    assert.equal(grouped[1].currency, 'USD')
    assert.equal(grouped[1].monthGrossCost, 24)
    assert.equal(grouped[1].overBudgetCount, 1)
  })
})

describe('Settings Center: VM/Service anomaly alerts & redacted config export/import', () => {
  it('evaluates CPU, memory, disk, and service down alerts according to rules', () => {
    const metrics: Metrics = {
      ts: 1700000000,
      uptime: 3600,
      cpu: { percent: 96.2, per_core: [96.2], iowait: 1, steal: 0 },
      load: [2.1, 1.8, 1.5],
      mem: {
        total: 2048,
        used: 1860,
        available: 188,
        percent: 90.8,
        buffers: 0,
        cached: 0,
        swap_total: 0,
        swap_used: 0
      },
      disks: [
        { mount: '/', device: '/dev/sda1', fs: 'ext4', total: 100, used: 88, free: 12, percent: 88 },
        { mount: '/boot', device: '/dev/sda2', fs: 'ext4', total: 10, used: 2, free: 8, percent: 20 }
      ],
      disk_io: { read_bps: 0, write_bps: 0, read_iops: 0, write_iops: 0 },
      net: { rx_bps: 0, tx_bps: 0, rx_total: 0, tx_total: 0, interfaces: [] },
      procs: 42,
      tcp: { established: 5, listen: 3, time_wait: 0 }
    }

    // Disabled rules produce no alerts
    assert.equal(
      evaluateVmMetricAlerts('vm-1', 'Prod', metrics, {
        enabled: false,
        cpuThreshold: 90,
        memThreshold: 90,
        diskThreshold: 85,
        alertOnOffline: true,
        alertOnServiceDown: true
      }).length,
      0
    )

    const mAlerts = evaluateVmMetricAlerts('vm-1', 'Prod', metrics, {
      enabled: true,
      cpuThreshold: 90,
      memThreshold: 90,
      diskThreshold: 85,
      alertOnOffline: true,
      alertOnServiceDown: true
    })
    assert.equal(mAlerts.length, 3)
    assert.ok(mAlerts.some((a) => a.key === 'vm:vm-1:cpu-high' && a.level === 'critical'))
    assert.ok(mAlerts.some((a) => a.key === 'vm:vm-1:mem-high' && a.level === 'warn'))
    assert.ok(mAlerts.some((a) => a.key === 'vm:vm-1:disk-high:/' && a.level === 'warn'))

    const services: Service[] = [
      {
        id: 'svc-1',
        name: 'nginx',
        display_name: 'Nginx',
        kind: 'nginx',
        category: 'web',
        source: 'docker',
        status: 'failed',
        health: 'down',
        ports: [],
        web: null,
        check: null,
        uptime: null
      },
      {
        id: 'svc-2',
        name: 'redis',
        display_name: 'Redis',
        kind: 'redis',
        category: 'db',
        source: 'docker',
        status: 'stopped',
        health: 'stopped',
        ports: [],
        web: null,
        check: null,
        uptime: null
      }
    ]
    const sAlerts = evaluateServiceAlerts('vm-1', 'Prod', services, {
      enabled: true,
      cpuThreshold: 90,
      memThreshold: 90,
      diskThreshold: 85,
      alertOnOffline: true,
      alertOnServiceDown: true
    })
    assert.equal(sAlerts.length, 1)
    assert.equal(sAlerts[0].key, 'svc:vm-1:svc-1:down')
  })

  it('exports redacted config with zero secrets and validates imports', () => {
    const settings: Settings = {
      proxy: { type: 'http', host: '127.0.0.1', port: 10808 },
      allowDirectFallback: false,
      browserUseProxy: true,
      closeToTray: true,
      launchAtLogin: true,
      startMinimized: false,
      metricsIntervalMs: 1000,
      servicesIntervalMs: 5000,
      historyPoints: 900,
      notificationsEnabled: true,
      alertCooldownMinutes: 15
    }
    const vms: VmConfig[] = [
      {
        id: 'vm-1',
        name: 'GCP Prod',
        kind: 'ssh',
        host: '34.87.24.14',
        port: 22,
        username: 'Klind',
        authType: 'password',
        password: 'SUPER-SECRET-SSH-PASS',
        passphrase: 'SUPER-SECRET-PASSPHRASE',
        agentToken: 'SUPER-SECRET-AGENT-TOKEN',
        hostFingerprint: 'SHA256:abc123',
        agentPort: 9527
      }
    ]
    const accounts: CloudBillingAccount[] = [
      {
        id: 'hw-1',
        name: '华为云',
        provider: 'huawei',
        mode: 'api',
        currency: 'CNY',
        autoRefreshMinutes: 60,
        creditGrants: [],
        huaweiAccessKey: 'HUAWEI_AK',
        huaweiSecretKey: 'SUPER-SECRET-HUAWEI-SK'
      }
    ]

    const bundle = buildRedactedExportBundle(settings, vms, accounts, '0.4.2')
    const serialized = JSON.stringify(bundle)
    assert.equal(serialized.includes('SUPER-SECRET'), false)
    assert.equal(bundle.schema, 'vmmon-export-v1')
    assert.equal(bundle.vms[0].hostFingerprint, 'SHA256:abc123')
    assert.equal(bundle.cloudBillingAccounts[0].huaweiAccessKey, 'HUAWEI_AK')

    const imported = parseImportBundle(serialized)
    assert.equal(imported.vms.length, 1)
    assert.equal(imported.cloudBillingAccounts.length, 1)
    assert.equal(imported.settings?.historyPoints, 900)

    assert.throws(() => parseImportBundle('{"schema":"bad-v0"}'), /不支持的配置导出格式/)
  })
})

describe('Custom cloud provider: JSON path mapping, secret handling & config import', () => {
  const customAccount = (overrides: Partial<CloudBillingAccount> = {}): CloudBillingAccount => ({
    id: 'custom-1',
    name: 'Vultr Prod',
    provider: 'custom',
    mode: 'api',
    currency: 'USD',
    autoRefreshMinutes: 60,
    creditGrants: [],
    customProviderName: 'Vultr',
    customProviderColor: '#007BFC',
    customConsoleUrl: 'https://my.vultr.com/billing/',
    customFetchMode: 'api',
    customApiUrl: 'https://api.example.com/v1/billing',
    customApiMethod: 'GET',
    customAuthType: 'bearer',
    customApiSecret: 'SUPER-SECRET-CUSTOM-KEY',
    customFieldMap: { monthGrossPath: 'data.items.0.amount', currencyPath: 'data.currency' },
    ...overrides
  })

  it('reads nested objects and array indexes by dot path and returns undefined for missing paths', () => {
    const res = { data: { currency: 'USD', zero: 0, empty: null, items: [{ amount: 12.5 }, { amount: '3.20' }] } }
    assert.equal(readJsonPath(res, 'data.currency'), 'USD')
    assert.equal(readJsonPath(res, 'data.items.0.amount'), 12.5)
    assert.equal(readJsonPath(res, ' data.items.1.amount '), '3.20')
    assert.equal(readJsonPath([{ a: 1 }], '0.a'), 1)
    assert.equal(readJsonPath(res, 'data.zero'), 0)
    assert.equal(readJsonPath(res, 'data.empty'), null)

    for (const path of [undefined, '', '   ', 'data..currency', 'data.missing', 'data.items.9.amount', 'data.empty.x', 'data.currency.x']) {
      assert.equal(readJsonPath(res, path), undefined, `path: ${String(path)}`)
    }
    assert.equal(readJsonPath(null, 'data'), undefined)
    // Inherited members and array properties are not data
    assert.equal(readJsonPath(res, 'toString'), undefined)
    assert.equal(readJsonPath(res, 'data.items.length'), undefined)
  })

  it('blocks prototype-related keys even when the response defines them as own properties', () => {
    const hostile: unknown = JSON.parse(
      '{"__proto__":{"v":1},"constructor":{"v":2},"prototype":{"v":3},"data":{"__proto__":{"v":4},"constructor":{"prototype":{"v":5}}}}'
    )
    for (const path of ['__proto__', '__proto__.v', 'constructor.v', 'prototype.v', 'data.__proto__.v', 'data.constructor.prototype.v']) {
      assert.equal(readJsonPath(hostile, path), undefined, `path: ${path}`)
    }
  })

  it('redacts customApiSecret and keeps it on edits that stay on the same origin', () => {
    const stored = customAccount()
    const dto = redactCloudBillingAccount(stored)
    assert.equal(dto.customApiSecret, undefined)
    assert.equal(dto.hasCustomSecret, true)
    assert.equal(redactCloudBillingAccount(customAccount({ customApiSecret: undefined })).hasCustomSecret, false)

    const merged = mergeCloudBillingSecrets({ ...dto, customApiUrl: 'https://api.example.com/v2/usage?scope=all' }, stored)
    assert.equal(merged.customApiSecret, 'SUPER-SECRET-CUSTOM-KEY')
    assert.equal('hasCustomSecret' in merged, false)
    assert.equal('clearCustomSecret' in merged, false)

    const replaced = mergeCloudBillingSecrets({ ...dto, customApiSecret: 'NEW-KEY' }, stored)
    assert.equal(replaced.customApiSecret, 'NEW-KEY')
  })

  it('never carries the stored secret to a different origin and honours clearCustomSecret', () => {
    const stored = customAccount()
    const dto = redactCloudBillingAccount(stored)
    const changedOrigins = [
      'http://api.example.com/v1/billing',
      'https://evil.example.net/v1/billing',
      'https://api.example.com.evil.net/v1/billing',
      'https://api.example.com:8443/v1/billing',
      'not a url'
    ]
    for (const customApiUrl of changedOrigins) {
      const merged = mergeCloudBillingSecrets({ ...dto, customApiUrl }, stored)
      assert.equal(merged.customApiSecret, undefined, `url: ${customApiUrl}`)
    }

    // Blanking the URL first must not become a way around the origin check
    const blanked = mergeCloudBillingSecrets({ ...dto, customApiUrl: '' }, stored)
    const redirected = mergeCloudBillingSecrets({ ...dto, customApiUrl: 'https://evil.example.net/' }, blanked)
    assert.equal(redirected.customApiSecret, undefined)

    // A newly typed secret is accepted together with the new origin
    const moved = mergeCloudBillingSecrets(
      { ...dto, customApiUrl: 'https://api.other.com/', customApiSecret: 'NEW-KEY' },
      stored
    )
    assert.equal(moved.customApiSecret, 'NEW-KEY')

    const cleared = mergeCloudBillingSecrets({ ...dto, clearCustomSecret: true }, stored)
    assert.equal(cleared.customApiSecret, undefined)
    assert.equal('clearCustomSecret' in cleared, false)
  })

  it('round-trips a valid custom account through export and import without its secret', () => {
    const settings: Settings = {
      proxy: { type: 'none', host: '', port: 0 },
      allowDirectFallback: false,
      browserUseProxy: false,
      closeToTray: true,
      metricsIntervalMs: 1000,
      servicesIntervalMs: 5000
    }
    const bundle = buildRedactedExportBundle(settings, [], [customAccount({ hasCustomSecret: true })], '0.4.2')
    const serialized = JSON.stringify(bundle)
    assert.equal(serialized.includes('SUPER-SECRET'), false)
    assert.equal('hasCustomSecret' in bundle.cloudBillingAccounts[0], false)

    const [acc] = parseImportBundle(serialized).cloudBillingAccounts
    assert.equal(acc.provider, 'custom')
    assert.equal(acc.customProviderName, 'Vultr')
    assert.equal(acc.customProviderColor, '#007BFC')
    assert.equal(acc.customConsoleUrl, 'https://my.vultr.com/billing/')
    assert.equal(acc.customApiUrl, 'https://api.example.com/v1/billing')
    assert.deepEqual(acc.customFieldMap, { monthGrossPath: 'data.items.0.amount', currencyPath: 'data.currency' })
  })

  it('drops only the unsafe custom fields on import and keeps the account', () => {
    const raw = JSON.stringify({
      schema: 'vmmon-export-v1',
      cloudBillingAccounts: [
        {
          ...customAccount(),
          customProviderColor: 'url(https://evil.example.net/x.png)',
          customConsoleUrl: 'javascript:alert(1)',
          customApiUrl: 'file:///etc/passwd',
          customManualNote: 42,
          customFieldMap: { monthGrossPath: { nested: true } },
          hasCustomSecret: true,
          clearCustomSecret: true
        }
      ]
    })
    const imported = parseImportBundle(raw).cloudBillingAccounts
    assert.equal(imported.length, 1)
    const acc = imported[0]
    assert.equal(acc.id, 'custom-1')
    assert.equal(acc.customProviderName, 'Vultr')
    for (const key of [
      'customProviderColor',
      'customConsoleUrl',
      'customApiUrl',
      'customManualNote',
      'customFieldMap',
      'customApiSecret',
      'hasCustomSecret',
      'clearCustomSecret'
    ]) {
      assert.equal(key in acc, false, `field should be dropped: ${key}`)
    }
  })
})

describe('SSH exec-relay fallback classification and security boundaries', () => {
  it('triggers fallback strictly for RFC 4254 reason 1/3 and unsupported channel errors', () => {
    assert.equal(shouldFallbackToExecRelay({ reason: 1, message: 'Channel open failure' }), true)
    assert.equal(shouldFallbackToExecRelay({ reason: 3, message: 'Channel open failure' }), true)
    assert.equal(shouldFallbackToExecRelay({ code: '3', message: 'open failed' }), true)
    assert.equal(
      shouldFallbackToExecRelay(new Error('channel 2: open failed: unknown channel type: unsupported channel type')),
      true
    )
    assert.equal(shouldFallbackToExecRelay(new Error('open failed: administratively prohibited')), true)
  })

  it('never falls back on reason 2 (CONNECT_FAILED), reason 4 (RESOURCE_SHORTAGE), or network errors', () => {
    assert.equal(shouldFallbackToExecRelay({ reason: 2, message: 'Connect failed' }), false)
    assert.equal(shouldFallbackToExecRelay({ reason: 4, message: 'Resource shortage' }), false)
    assert.equal(shouldFallbackToExecRelay(new Error('Connection refused')), false)
    assert.equal(shouldFallbackToExecRelay(new Error('ETIMEDOUT')), false)
    assert.equal(shouldFallbackToExecRelay(null), false)
  })

  it('rejects invalid ports, shell injection attempts, and non-loopback SSRF hosts', () => {
    assert.deepEqual(validateExecRelayTarget('127.0.0.1', 9527), { host: '127.0.0.1', port: 9527 })
    assert.deepEqual(validateExecRelayTarget('localhost', 8080), { host: '127.0.0.1', port: 8080 })
    // B9: Explicit IPv6 loopback is preserved instead of forced to 127.0.0.1
    assert.deepEqual(validateExecRelayTarget('::1', 443), { host: '::1', port: 443 })

    for (const badPort of [0, -1, 65536, 70000, NaN, 80.5, '9527; id' as unknown as number]) {
      assert.throws(() => validateExecRelayTarget('127.0.0.1', badPort))
      assert.throws(() => buildExecRelayCommand(badPort))
    }
    for (const badHost of ['10.0.0.5', '169.254.169.254', 'example.com', '127.0.0.1:9527']) {
      assert.throws(() => validateExecRelayTarget(badHost, 9527))
    }
  })

  it('builds a base64-encoded python3 relay command with strict port argument and zero embedded secrets', () => {
    const cmd = buildExecRelayCommand(9527)
    assert.match(cmd, /^python3 -u -c "import base64,sys;exec\(base64\.b64decode\('[A-Za-z0-9+/=]+'\)\)" 9527$/)
    const cmdV6 = buildExecRelayCommand(8080, '::1')
    assert.match(cmdV6, /^python3 -u -c "import base64,sys;exec\(base64\.b64decode\('[A-Za-z0-9+/=]+'\)\)" 8080 ::1$/)
    assert.ok(EXEC_RELAY_PYTHON_SCRIPT.includes('("127.0.0.1", "::1")'))
    assert.ok(EXEC_RELAY_PYTHON_SCRIPT.includes('sock_read_eof and not to_out and stdin_eof and not to_sock'))
    assert.ok(EXEC_RELAY_PYTHON_SCRIPT.includes('half_close_deadline'))
    assert.ok(!cmd.includes('Bearer'))
  })

  it('validates VM forwardMode during config import', () => {
    const raw = JSON.stringify({
      schema: 'vmmon-export-v1',
      vms: [
        { id: 'v1', name: 'Hoody', kind: 'ssh', host: '1.2.3.4', port: 22, username: 'u', authType: 'key', agentPort: 9527, forwardMode: 'exec-relay' },
        { id: 'v2', name: 'Bad', kind: 'ssh', host: '1.2.3.4', port: 22, username: 'u', authType: 'key', agentPort: 9527, forwardMode: 'evil-mode' }
      ]
    })
    const parsed = parseImportBundle(raw)
    assert.equal(parsed.vms[0].forwardMode, 'exec-relay')
    assert.equal(parsed.vms[1].forwardMode, undefined)
  })
})

describe('Billing edge-case hardening (M-08..M-12)', () => {
  it('guards against money scaling overflow and 32-bit timer interval overflow (M-10, M-12)', () => {
    assert.equal(scaleMoneyValue(1250, 0.01), 12.5)
    assert.equal(scaleMoneyValue(1e308, 10), null)
    assert.equal(scaleMoneyValue(1e13, 1), null)
    assert.equal(scaleMoneyValue(10, 0), null)

    assert.equal(clampBillingRefreshMinutes(0, 5), 0)
    assert.equal(clampBillingRefreshMinutes(-10, 5), 0)
    assert.equal(clampBillingRefreshMinutes(2, 5), 5)
    assert.equal(clampBillingRefreshMinutes(43200, 5), MAX_BILLING_REFRESH_MINUTES)
    assert.equal(clampBillingRefreshMinutes(Infinity, 5), 0)
  })

  it('ignores invalid hidden draft fields from inactive custom mode during normalizeCustomProvider (M-11)', () => {
    const manualWithBadHiddenApi: CloudBillingAccount = {
      id: 'c-manual',
      name: 'VPS Monthly',
      provider: 'custom',
      mode: 'api',
      currency: 'USD',
      autoRefreshMinutes: 60,
      creditGrants: [],
      customProviderName: 'RackNerd',
      customFetchMode: 'manual',
      customManualGross: 12,
      // Hidden stale API fields that would previously throw
      customApiUrl: 'not-a-url',
      customValueScale: 0,
      customFieldMap: { monthGrossPath: '__proto__.x' }
    }
    const normalized = normalizeCustomProvider(manualWithBadHiddenApi)
    assert.equal(normalized.customFetchMode, 'manual')
    assert.equal(normalized.customManualGross, 12)
    assert.equal(normalized.customApiUrl, undefined)
    assert.equal(normalized.customValueScale, 1)
  })

  it('reports only active expiring grants in alert and skips false low-balance alert on spend-only accounts (M-08, M-09)', () => {
    const nowTs = Date.parse('2026-12-25T12:00:00Z')
    const acc: CloudBillingAccount = {
      id: 'c-alerts',
      name: 'Custom Cloud',
      provider: 'custom',
      mode: 'api',
      currency: 'USD',
      creditLowThreshold: 20,
      autoRefreshMinutes: 60,
      creditGrants: []
    }
    // Spend-only summary (no cashBalance, no grants) must NOT emit credit-low alert
    const spendOnly: CloudBillingSummary = {
      accountId: acc.id,
      accountName: acc.name,
      provider: 'custom',
      fetchedAt: nowTs,
      mode: 'bigquery',
      currency: 'USD',
      invoiceMonth: '202612',
      account: null,
      accounts: [],
      cashBalance: null,
      monthGrossCost: 15,
      monthPromoDeduction: 0,
      monthOtherDiscounts: 0,
      monthNetCost: 15,
      prevMonthGrossCost: 0,
      prevMonthNetCost: 0,
      totalCreditGranted: 0,
      totalCreditUsed: 0,
      totalCreditRemaining: 0,
      earliestExpiry: null,
      dailyBurnRate7d: 1,
      estimatedRunwayDays: null,
      grantsBreakdown: [],
      discoveredCredits: [],
      dailyTrend: [],
      byService: [],
      byProject: [],
      topSkus: [],
      warnings: []
    }
    assert.equal(evaluateBillingAlerts(acc, spendOnly, nowTs).some((a) => a.kind === 'credit-low'), false)

    // Expiring alert must report ONLY the $5 grant expiring in 2 days, NOT the $100 grant expiring in 6 months or expired $50 grant
    const withGrants: CloudBillingSummary = {
      ...spendOnly,
      totalCreditGranted: 155,
      totalCreditRemaining: 105,
      earliestExpiry: '2026-12-20',
      grantsBreakdown: [
        { id: 'old', name: 'Expired', total: 50, used: 0, remaining: 0, expiresAt: '2026-12-20', expired: true },
        { id: 'soon', name: 'Soon', total: 5, used: 0, remaining: 5, expiresAt: '2026-12-27', expired: false },
        { id: 'later', name: 'Later', total: 100, used: 0, remaining: 100, expiresAt: '2027-06-30', expired: false }
      ]
    }
    const alerts = evaluateBillingAlerts(acc, withGrants, nowTs)
    const expAlert = alerts.find((a) => a.kind === 'credit-expiring')
    assert.ok(expAlert)
    assert.ok(expAlert.message.includes('USD 5.00'))
    assert.ok(expAlert.message.includes('2026-12-27'))
    assert.ok(!expAlert.message.includes('105.00'))
  })

  it('triggers credit-low when custom API explicitly returns 0 credit balance (M-08) and separates multi-date expiries (L-02)', () => {
    const nowTs = Date.parse('2026-12-25T12:00:00Z')
    const acc: CloudBillingAccount = {
      id: 'c-zero',
      name: 'Zero Credit Cloud',
      provider: 'custom',
      mode: 'api',
      currency: 'USD',
      creditLowThreshold: 10,
      autoRefreshMinutes: 60,
      creditGrants: []
    }
    const zeroCredit: CloudBillingSummary = {
      accountId: acc.id,
      accountName: acc.name,
      provider: 'custom',
      fetchedAt: nowTs,
      mode: 'bigquery',
      currency: 'USD',
      invoiceMonth: '202612',
      account: null,
      accounts: [],
      cashBalance: null,
      hasCreditBalanceData: true,
      monthGrossCost: 2,
      monthPromoDeduction: 0,
      monthOtherDiscounts: 0,
      monthNetCost: 2,
      prevMonthGrossCost: 0,
      prevMonthNetCost: 0,
      totalCreditGranted: 0,
      totalCreditUsed: 0,
      totalCreditRemaining: 0,
      earliestExpiry: null,
      dailyBurnRate7d: 0.5,
      estimatedRunwayDays: null,
      grantsBreakdown: [],
      discoveredCredits: [],
      dailyTrend: [],
      byService: [],
      byProject: [],
      topSkus: [],
      warnings: []
    }
    const lowAlerts = evaluateBillingAlerts(acc, zeroCredit, nowTs)
    assert.equal(lowAlerts.some((a) => a.kind === 'credit-low'), true)

    // L-02: Two grants expiring on different dates within 7 days must not conflate total onto earliest day
    const multiDate: CloudBillingSummary = {
      ...zeroCredit,
      totalCreditGranted: 25,
      totalCreditRemaining: 25,
      grantsBreakdown: [
        { id: 'g1', name: 'Soonest', total: 5, used: 0, remaining: 5, expiresAt: '2026-12-27', expired: false },
        { id: 'g2', name: 'LaterInWeek', total: 20, used: 0, remaining: 20, expiresAt: '2026-12-30', expired: false }
      ]
    }
    const expAlert = evaluateBillingAlerts(acc, multiDate, nowTs).find((a) => a.kind === 'credit-expiring')
    assert.ok(expAlert)
    assert.ok(expAlert.message.includes('USD 25.00'))
    assert.ok(expAlert.message.includes('USD 5.00'))
    assert.ok(expAlert.message.includes('2026-12-27'))
    assert.ok(!expAlert.message.includes('USD 25.00 赠金将在 2 天内'))
  })

  it('honours clear* secret flags on single merge without restoring secrets (H-01) and refreshes relay deadline on writes (L-01)', () => {
    const existingAws: CloudBillingAccount = {
      id: 'aws-1',
      name: 'AWS Prod',
      provider: 'aws',
      mode: 'api',
      currency: 'USD',
      autoRefreshMinutes: 720,
      creditGrants: [],
      awsAccessKeyId: 'AKIAEXAMPLE',
      awsSecretAccessKey: 'SECRET-AWS-KEY',
      awsSessionToken: 'SESSION-TOK'
    }
    const dto = redactCloudBillingAccount(existingAws)
    const cleared = mergeCloudBillingSecrets({ ...dto, mode: 'unconfigured', clearAwsSecret: true }, existingAws)
    assert.equal(cleared.awsSecretAccessKey, undefined)
    assert.equal(cleared.awsSessionToken, undefined)
    assert.equal('clearAwsSecret' in cleared, false)

    // L-01: Relay script refreshes half_close_deadline on both sock.send and os.write progress
    const deadlineUpdates = EXEC_RELAY_PYTHON_SCRIPT.match(/half_close_deadline = time\.monotonic\(\) \+ HALF_CLOSE_GRACE/g) || []
    assert.ok(deadlineUpdates.length >= 6, `expected >= 6 deadline updates (2 half-close + 2 reads + 2 writes), got ${deadlineUpdates.length}`)
    assert.equal(EXPECTED_AGENT_VERSION, '0.3.10')
  })
})

describe('Trilateral v2.2.4 hardening (B1, B4, #2, #5, #6, N11)', () => {
  it('preserves RELAY_SLOT_EXHAUSTED error code end-to-end via AgentClient direct stream opener (B1)', async () => {
    const client = new AgentClient(async () => {
      const err = new Error('exec-relay 等待队列已满') as Error & { code?: string }
      err.code = 'RELAY_SLOT_EXHAUSTED'
      throw err
    }, 'test-token')
    try {
      await assert.rejects(
        () => client.get('/api/v1/metrics', 2000),
        (err: unknown) => (err as { code?: string })?.code === 'RELAY_SLOT_EXHAUSTED'
      )
    } finally {
      client.destroy()
    }
  })

  it('enforces persist:gcp-console domain allowlist (#2) and loopback detection (#5)', () => {
    assert.equal(isAllowedGcpConsoleSessionUrl('https://console.cloud.google.com/billing/01AAAA-BBBBBB-CCCCCC/credits'), true)
    assert.equal(isAllowedGcpConsoleSessionUrl('https://accounts.google.com/signin/v2'), true)
    assert.equal(isAllowedGcpConsoleSessionUrl('http://console.cloud.google.com/billing'), false)
    assert.equal(isAllowedGcpConsoleSessionUrl('https://console.cloud.google.com.evil.com/'), false)
    assert.equal(isAllowedGcpConsoleSessionUrl('https://example.com/'), false)

    assert.equal(isLoopbackHost('127.0.0.1'), true)
    assert.equal(isLoopbackHost('localhost'), true)
    assert.equal(isLoopbackHost('[::1]'), true)
    assert.equal(isLoopbackHost('my-nas.local'), true)
    assert.equal(isLoopbackHost('api.example.com'), false)
  })

  it('strips VM clear* flags via strict import allowlist (#6), parses [IPv6]:port (N11), and filters earliest active expiry (B4)', () => {
    const hostileBundle = JSON.stringify({
      schema: 'vmmon-export-v1',
      vms: [
        {
          id: 'vm-1',
          name: 'Imported',
          kind: 'ssh',
          host: 'ssh://root@[::1]:2222',
          port: 22,
          username: '',
          authType: 'password',
          password: 'injected-password',
          clearPassword: true,
          clearPassphrase: true,
          clearAgentToken: true,
          agentPort: 9527
        }
      ]
    })
    const { vms } = parseImportBundle(hostileBundle)
    assert.equal(vms.length, 1)
    assert.equal(vms[0].host, '::1')
    assert.equal(vms[0].port, 2222)
    assert.equal(vms[0].username, 'root')
    assert.equal('clearPassword' in vms[0], false)
    assert.equal('clearPassphrase' in vms[0], false)
    assert.equal('clearAgentToken' in vms[0], false)

    const existing: VmConfig = {
      id: 'vm-1',
      name: 'Existing',
      kind: 'ssh',
      host: '::1',
      port: 2222,
      username: 'root',
      authType: 'password',
      password: 'kept-local-password',
      agentPort: 9527
    }
    const merged = mergeVmSecrets(vms[0], existing)
    assert.equal(merged.password, 'kept-local-password')

    // B4: computeEarliestActiveExpiry ignores expired, zero-remaining, and undated grants
    assert.equal(
      computeEarliestActiveExpiry(
        [
          { expiresAt: '2026-12-01', remaining: 50, expired: true },
          { expiresAt: '2026-12-26', remaining: 0, expired: false },
          { expiresAt: '2027-03-01', remaining: 25, expired: false },
          { expiresAt: '2027-01-15', remaining: 10, expired: false },
          { remaining: 99, expired: false }
        ],
        '2026-12-25'
      ),
      '2027-01-15'
    )
  })
})

describe('SSH openTunnel concurrent target switching (H-03)', () => {
  it('serializes concurrent target switches for the same key and never leaks orphaned listeners', async () => {
    const vm: VmConfig = {
      id: 'vm-tunnel-race',
      name: 'Race Test',
      kind: 'ssh',
      host: '127.0.0.1',
      port: 22,
      username: 'tester',
      authType: 'key',
      agentPort: 9527
    }
    const session = new SshSession(vm)
    try {
      const results = await Promise.all([
        session.openTunnel('svc-key', '127.0.0.1', 18001),
        session.openTunnel('svc-key', '127.0.0.1', 18002),
        session.openTunnel('svc-key', '127.0.0.1', 18003)
      ])
      const activeMap = (session as unknown as { tunnels: Map<string, { server: { listening: boolean } }> }).tunnels
      assert.equal(activeMap.size, 1)
      const winner = activeMap.get('svc-key')
      assert.ok(winner)
      const listeningCount = results.filter((t) => t.server.listening).length
      assert.equal(listeningCount, 1, 'exactly one net.Server must remain listening after concurrent target switches')
      assert.equal(winner.server.listening, true)
    } finally {
      session.end()
    }
    const afterEnd = (session as unknown as { tunnels: Map<string, unknown> }).tunnels
    assert.equal(afterEnd.size, 0)
  })
})
