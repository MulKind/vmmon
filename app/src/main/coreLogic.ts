import { createHash, randomUUID } from 'crypto'
import type {
  CloudBillingAccount,
  CreditGrant,
  CustomAuthType,
  CustomBillingFieldMap,
  GcpBillingConfig,
  Metrics,
  Service,
  Settings,
  VmAlertRules,
  VmConfig
} from '../shared/types'
import { compareSemver, EXPECTED_AGENT_VERSION, isAgentOutdated, parseSemverTuple } from '../shared/agentVersion.ts'
import { CLOUD_SECRET_FIELDS } from './cloudSigners.ts'

export { CLOUD_SECRET_FIELDS, compareSemver, EXPECTED_AGENT_VERSION, isAgentOutdated, parseSemverTuple }

// ---------- Host & URL Sanitization ----------

export function sanitizeVmHost(vm: VmConfig): VmConfig {
  if (!vm.host) return vm
  let h = vm.host.trim().replace(/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//, '')
  const slash = h.indexOf('/')
  if (slash >= 0) h = h.slice(0, slash)
  const at = h.lastIndexOf('@')
  if (at >= 0) {
    if (!vm.username) vm.username = h.slice(0, at)
    h = h.slice(at + 1)
  }
  const bracketV6 = h.match(/^\[([^\]]+)\](?::(\d+))?$/)
  if (bracketV6) {
    h = bracketV6[1]
    if (bracketV6[2] && (!vm.port || vm.port === 22)) vm.port = Number(bracketV6[2])
  } else {
    const colon = h.match(/^([^:]+):(\d+)$/)
    if (colon) {
      h = colon[1]
      if (!vm.port || vm.port === 22) vm.port = Number(colon[2])
    }
  }
  vm.host = h.trim()
  return vm
}

export function isLoopbackHost(host: string): boolean {
  const h = (host || '').trim().toLowerCase().replace(/^\[|\]$/g, '')
  return h === 'localhost' || h === '::1' || h.startsWith('127.') || h.endsWith('.local')
}

export function isSafeHttpUrl(url: string): boolean {
  try {
    const u = new URL(url)
    return u.protocol === 'http:' || u.protocol === 'https:'
  } catch {
    return false
  }
}

export function isLocalTunnelUrl(url: string): boolean {
  try {
    const u = new URL(url)
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return false
    return u.hostname === '127.0.0.1' || u.hostname === 'localhost' || u.hostname === '[::1]'
  } catch {
    return false
  }
}

const ALLOWED_GCP_CONSOLE_HOSTS = new Set(['console.cloud.google.com', 'console.developers.google.com'])

export function isAllowedGcpConsoleUrl(url: string): boolean {
  try {
    const u = new URL(url)
    return u.protocol === 'https:' && ALLOWED_GCP_CONSOLE_HOSTS.has(u.hostname.toLowerCase())
  } catch {
    return false
  }
}

const ALLOWED_GCP_SESSION_EXACT_HOSTS = new Set([
  'console.cloud.google.com',
  'console.developers.google.com',
  'accounts.google.com',
  'accounts.youtube.com',
  'myaccount.google.com',
  'gds.google.com',
  'signin.google.com',
  'payments.google.com',
  'pay.google.com',
  'cloud.google.com'
])

/**
 * #2: Allowlist of HTTPS hosts permitted for main-frame navigation inside the authenticated
 * `persist:gcp-console` partition (GCP Console + Google sign-in / OAuth / Billing hosts).
 */
export function isAllowedGcpConsoleSessionUrl(url: string): boolean {
  try {
    const u = new URL(url)
    if (u.protocol !== 'https:') return false
    const host = u.hostname.toLowerCase()
    if (ALLOWED_GCP_SESSION_EXACT_HOSTS.has(host)) return true
    if (host.endsWith('.console.cloud.google.com') || host.endsWith('.accounts.google.com')) return true
    return false
  } catch {
    return false
  }
}

export function extractAllowedGcpConsoleUrl(text: string): string | null {
  const matches = text.match(/https:\/\/[^\s）)"'<>]+/g)
  if (!matches) return null
  for (const raw of matches) {
    const cleaned = raw.replace(/[.,;:!?]+$/, '')
    if (isAllowedGcpConsoleUrl(cleaned)) return cleaned
  }
  return null
}

export function validateAllowedTokenUri(tokenUri?: string): string {
  const raw = (tokenUri || 'https://oauth2.googleapis.com/token').trim()
  let u: URL
  try {
    u = new URL(raw)
  } catch {
    throw new Error('服务账号 token_uri 不是合法的 URL')
  }
  if (
    u.protocol !== 'https:' ||
    (u.hostname !== 'oauth2.googleapis.com' && u.hostname !== 'www.googleapis.com') ||
    (u.port !== '' && u.port !== '443')
  ) {
    throw new Error(`拒绝不受信任的服务账号 token_uri 主机: "${u.hostname}"（仅允许 oauth2.googleapis.com）`)
  }
  return u.toString()
}

export function validateBqProjectId(projectId: string): string {
  const p = projectId.trim()
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._:-]{1,127}$/.test(p)) {
    throw new Error(`GCP Project ID 格式不合法: "${projectId}"`)
  }
  return p
}

export function validateBqIdentifier(value: string, label: string): string {
  const v = value.trim()
  if (!/^[a-zA-Z0-9_]{1,1024}$/.test(v)) {
    throw new Error(`${label} 格式不合法: "${value}"（仅允许字母、数字与下划线）`)
  }
  return v
}

export function formatValidatedBqTableRef(projectId: string, datasetId: string, tableId: string): string {
  const p = validateBqProjectId(projectId)
  const d = validateBqIdentifier(datasetId, 'BigQuery Dataset 名称')
  const t = validateBqIdentifier(tableId, 'BigQuery 表名')
  return `\`${p}.${d}.${t}\``
}

export function stripAnsiSequences(input: string): string {
  return input
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '')
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '')
    .replace(/[\x00-\x08\x0b-\x1f\x7f]/g, '')
}

export function buildSafeKeyFilename(username: string, uuid = randomUUID()): string {
  const safeSlug = (username || 'user').replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 24) || 'user'
  return `vmmon_ed25519_${safeSlug}_${uuid.slice(0, 8)}`
}

// ---------- SSH Host Key TOFU Verification ----------

export function computeHostFingerprint(key: Buffer): string {
  return 'SHA256:' + createHash('sha256').update(key).digest('base64').replace(/=+$/, '')
}

export function verifyOrPinHostKey(
  pinned: string | undefined,
  presentedKey: Buffer
): { ok: boolean; fingerprint: string; shouldPin: boolean } {
  const fingerprint = computeHostFingerprint(presentedKey)
  if (!pinned) return { ok: true, fingerprint, shouldPin: true }
  return { ok: pinned === fingerprint, fingerprint, shouldPin: false }
}

// ---------- SSH Exec-Relay Fallback (RFC 4254 Reason Classification) ----------

/**
 * Determine whether an ssh2 `forwardOut` (direct-tcpip) error indicates the SSH server/gateway
 * forbids or does not implement TCP port forwarding (RFC 4254 reason 1 or 3), vs transient
 * target-not-listening / resource errors (reason 2 or 4) that must NOT trigger fallback.
 */
export function shouldFallbackToExecRelay(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false
  const e = err as { reason?: number | string; code?: number | string; message?: string }
  const rawReason = e.reason ?? e.code
  const reason = typeof rawReason === 'number' || (typeof rawReason === 'string' && /^\d+$/.test(rawReason.trim()))
    ? Number(rawReason)
    : NaN
  if (reason === 1 || reason === 3) return true
  if (reason === 2 || reason === 4) return false

  const msg = String(e.message ?? '').toLowerCase()
  if (
    msg.includes('connect failed') ||
    msg.includes('connection refused') ||
    msg.includes('econnrefused') ||
    msg.includes('resource shortage')
  ) {
    return false
  }
  return (
    msg.includes('unsupported channel type') ||
    msg.includes('unknown channel type') ||
    msg.includes('administratively prohibited') ||
    (msg.includes('open failed') && msg.includes('prohibited')) ||
    (msg.includes('direct-tcpip') && (msg.includes('disabled') || msg.includes('not supported') || msg.includes('unsupported')))
  )
}

/**
 * Enforce security boundary for SSH exec-relay: only loopback targets (127.0.0.1 or ::1) and valid integer ports 1..65535.
 * B9: Preserves explicit IPv6 loopback `::1` while normalizing wildcard/localhost addresses to `127.0.0.1`.
 */
export function validateExecRelayTarget(
  remoteHost: string,
  remotePort: number
): { host: '127.0.0.1' | '::1'; port: number } {
  const normalizedHost = (remoteHost || '127.0.0.1').trim().toLowerCase().replace(/^\[|\]$/g, '')
  const allowedHosts = new Set(['127.0.0.1', 'localhost', '::1', '0.0.0.0', '::', ''])
  if (!allowedHosts.has(normalizedHost)) {
    throw new Error(`exec-relay 仅允许转发至远端本机回环地址，拒绝目标主机: "${remoteHost}"`)
  }
  if (typeof remotePort !== 'number' || !Number.isInteger(remotePort) || remotePort < 1 || remotePort > 65535) {
    throw new Error(`无效的远端端口号: ${String(remotePort)}`)
  }
  return { host: normalizedHost === '::1' ? '::1' : '127.0.0.1', port: remotePort }
}

/**
 * Zero-dependency Python 3 non-blocking bidirectional TCP relay with backpressure & clean EOF handling.
 * Connects strictly to loopback (127.0.0.1 or ::1):<port>; HTTP headers & tokens stay inside the TCP stream, never in argv.
 */
export const EXEC_RELAY_PYTHON_SCRIPT = [
  'import errno, os, selectors, socket, sys, time',
  'port = int(sys.argv[1])',
  'host = sys.argv[2] if len(sys.argv) > 2 else "127.0.0.1"',
  'if host not in ("127.0.0.1", "::1") or not (1 <= port <= 65535):',
  '    sys.exit(2)',
  'try:',
  '    sock = socket.create_connection((host, port), timeout=5)',
  'except OSError as exc:',
  '    sys.stderr.write(f"connect failed: {exc}\\n")',
  '    sys.exit(3)',
  'try:',
  '    sock.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)',
  'except OSError:',
  '    pass',
  'sock.setblocking(False)',
  'in_fd = sys.stdin.buffer.fileno()',
  'out_fd = sys.stdout.buffer.fileno()',
  'os.set_blocking(in_fd, False)',
  'os.set_blocking(out_fd, False)',
  'sel = selectors.DefaultSelector()',
  'HIGH_WATER = 262144',
  'HALF_CLOSE_GRACE = 15.0',
  'to_sock = bytearray()',
  'to_out = bytearray()',
  'stdin_eof = False',
  'sock_read_eof = False',
  'sock_write_shutdown = False',
  'out_closed = False',
  'fatal_error = False',
  'half_close_deadline = None',
  'def close_out():',
  '    global out_closed',
  '    if out_closed:',
  '        return',
  '    out_closed = True',
  '    try:',
  '        sel.unregister(out_fd)',
  '    except Exception:',
  '        pass',
  '    try:',
  '        os.close(out_fd)',
  '    except OSError:',
  '        pass',
  'def sync():',
  '    for fd, mask, tag in (',
  '        (in_fd, 0 if (stdin_eof or len(to_sock) >= HIGH_WATER) else selectors.EVENT_READ, "in"),',
  '        (out_fd, 0 if out_closed else (selectors.EVENT_WRITE if to_out else 0), "out"),',
  '        (sock, (0 if (sock_read_eof or len(to_out) >= HIGH_WATER) else selectors.EVENT_READ) | (selectors.EVENT_WRITE if (to_sock and not sock_write_shutdown) else 0), "sock"),',
  '    ):',
  '        try:',
  '            key = sel.get_key(fd)',
  '        except KeyError:',
  '            key = None',
  '        if mask:',
  '            if key is None:',
  '                sel.register(fd, mask, tag)',
  '            elif key.events != mask:',
  '                sel.modify(fd, mask, tag)',
  '        elif key is not None:',
  '            sel.unregister(fd)',
  'try:',
  '    while not fatal_error:',
  '        if stdin_eof and not to_sock and not sock_write_shutdown:',
  '            sock_write_shutdown = True',
  '            try:',
  '                sock.shutdown(socket.SHUT_WR)',
  '            except OSError:',
  '                pass',
  '            if half_close_deadline is None:',
  '                half_close_deadline = time.monotonic() + HALF_CLOSE_GRACE',
  '        if sock_read_eof and not to_out and not out_closed:',
  '            close_out()',
  '            if half_close_deadline is None:',
  '                half_close_deadline = time.monotonic() + HALF_CLOSE_GRACE',
  '        if sock_read_eof and not to_out and stdin_eof and not to_sock:',
  '            break',
  '        timeout = 30.0',
  '        if half_close_deadline is not None:',
  '            rem = half_close_deadline - time.monotonic()',
  '            if rem <= 0:',
  '                break',
  '            timeout = min(timeout, rem)',
  '        sync()',
  '        events = sel.select(timeout=timeout)',
  '        for key, ev in events:',
  '            tag = key.data',
  '            if tag == "in" and (ev & selectors.EVENT_READ):',
  '                try:',
  '                    chunk = os.read(in_fd, 65536)',
  '                except BlockingIOError:',
  '                    continue',
  '                except OSError:',
  '                    chunk = b""',
  '                if not chunk:',
  '                    stdin_eof = True',
  '                else:',
  '                    to_sock.extend(chunk)',
  '                    if half_close_deadline is not None:',
  '                        half_close_deadline = time.monotonic() + HALF_CLOSE_GRACE',
  '            elif tag == "sock":',
  '                if ev & selectors.EVENT_READ:',
  '                    try:',
  '                        chunk = sock.recv(65536)',
  '                    except BlockingIOError:',
  '                        chunk = None',
  '                    except OSError:',
  '                        chunk = b""',
  '                    if chunk == b"":',
  '                        sock_read_eof = True',
  '                    elif chunk:',
  '                        to_out.extend(chunk)',
  '                        if half_close_deadline is not None:',
  '                            half_close_deadline = time.monotonic() + HALF_CLOSE_GRACE',
  '                if (ev & selectors.EVENT_WRITE) and to_sock:',
  '                    try:',
  '                        n = sock.send(to_sock)',
  '                        if n > 0:',
  '                            del to_sock[:n]',
  '                            if half_close_deadline is not None:',
  '                                half_close_deadline = time.monotonic() + HALF_CLOSE_GRACE',
  '                    except BlockingIOError:',
  '                        pass',
  '                    except OSError:',
  '                        to_sock.clear()',
  '                        stdin_eof = True',
  '                        sock_write_shutdown = True',
  '            elif tag == "out" and (ev & selectors.EVENT_WRITE) and to_out:',
  '                try:',
  '                    n = os.write(out_fd, to_out)',
  '                    if n > 0:',
  '                        del to_out[:n]',
  '                        if half_close_deadline is not None:',
  '                            half_close_deadline = time.monotonic() + HALF_CLOSE_GRACE',
  '                except BlockingIOError:',
  '                    pass',
  '                except OSError as exc:',
  '                    if exc.errno in (errno.EPIPE, errno.ECONNRESET, errno.EBADF):',
  '                        to_out.clear()',
  '                        sock_read_eof = True',
  '                        close_out()',
  '                        fatal_error = True',
  '                        break',
  '                    raise',
  'finally:',
  '    sel.close()',
  '    sock.close()',
  ''
].join('\n')

const EXEC_RELAY_B64 = Buffer.from(EXEC_RELAY_PYTHON_SCRIPT, 'utf8').toString('base64')

export function buildExecRelayCommand(remotePort: number, remoteHost: string = '127.0.0.1'): string {
  const { host, port } = validateExecRelayTarget(remoteHost, remotePort)
  const hostArg = host === '::1' ? ' ::1' : ''
  return `python3 -u -c "import base64,sys;exec(base64.b64decode('${EXEC_RELAY_B64}'))" ${port}${hostArg}`
}

// ---------- Credential DTO Redaction & Merging ----------

export function redactVm(vm: VmConfig): VmConfig {
  return {
    ...vm,
    password: undefined,
    passphrase: undefined,
    agentToken: undefined,
    hasPassword: Boolean(vm.password),
    hasPassphrase: Boolean(vm.passphrase),
    hasAgentToken: Boolean(vm.agentToken)
  }
}

export function redactBilling(cfg: GcpBillingConfig): GcpBillingConfig {
  return {
    ...cfg,
    serviceAccountJson: undefined,
    hasServiceAccountKey: Boolean(cfg.serviceAccountJson)
  }
}

export function mergeVmSecrets(incoming: VmConfig, existing?: VmConfig): VmConfig {
  const merged: VmConfig = sanitizeVmHost({ ...incoming })
  if (existing) {
    const endpointChanged =
      existing.host !== merged.host ||
      (existing.port || 22) !== (merged.port || 22) ||
      (existing.username || '') !== (merged.username || '')

    // H-02: Never auto-inherit SSH secrets or Agent tokens across host/port/username changes
    if (!endpointChanged) {
      if (!merged.password && !merged.clearPassword) merged.password = existing.password
      if (!merged.passphrase && !merged.clearPassphrase) merged.passphrase = existing.passphrase
      if (!merged.agentToken && !merged.clearAgentToken) merged.agentToken = existing.agentToken
    }

    if (merged.hostFingerprint === '') {
      merged.hostFingerprint = undefined
    } else if (endpointChanged && merged.hostFingerprint === existing.hostFingerprint) {
      merged.hostFingerprint = undefined
    } else if (!endpointChanged && merged.hostFingerprint === undefined) {
      merged.hostFingerprint = existing.hostFingerprint
    }
  } else if (merged.hostFingerprint === '') {
    merged.hostFingerprint = undefined
  }
  delete merged.hasPassword
  delete merged.hasPassphrase
  delete merged.hasAgentToken
  delete merged.clearPassword
  delete merged.clearPassphrase
  delete merged.clearAgentToken
  return merged
}

export function mergeBillingSecrets(incoming: GcpBillingConfig, existing?: GcpBillingConfig): GcpBillingConfig {
  const merged: GcpBillingConfig = { ...incoming }
  if (!merged.serviceAccountJson && !merged.clearServiceAccountKey && existing?.serviceAccountJson) {
    merged.serviceAccountJson = existing.serviceAccountJson
    if (!merged.serviceAccountEmail) merged.serviceAccountEmail = existing.serviceAccountEmail
  }
  delete merged.hasServiceAccountKey
  delete merged.clearServiceAccountKey
  return merged
}

// ---------- Strict Billing Account & Export Table Matching ----------

export function extractAccountIdFromTable(tableId: string): string | undefined {
  const m = /_([0-9A-F]{6}_[0-9A-F]{6}_[0-9A-F]{6})$/i.exec(tableId.trim())
  return m ? m[1].toUpperCase().replace(/_/g, '-') : undefined
}

export function selectBillingExportTable(
  tables: string[],
  explicitTableId?: string,
  preferredBillingId?: string
): string {
  const explicit = explicitTableId?.trim() || ''
  const preferred = preferredBillingId?.trim().toUpperCase() || ''

  if (explicit) {
    const inferred = extractAccountIdFromTable(explicit)
    if (preferred && inferred && inferred !== preferred) {
      throw new Error(
        `指定的账单表 "${explicit}" 属于结算账户 ${inferred}，与配置的结算账户 ID "${preferred}" 冲突`
      )
    }
    return explicit
  }

  const stdTables = tables.filter((t) => /^gcp_billing_export_v1_/i.test(t))
  const resTables = tables.filter((t) => /^gcp_billing_export_resource_v1_/i.test(t))
  const candidates = [...stdTables, ...resTables]

  if (candidates.length === 0) {
    throw new Error(
      '数据集中尚未生成 gcp_billing_export_v1_* 账单表（刚开启导出后通常需等待数小时由 Google 自动建表）'
    )
  }

  if (preferred) {
    const normPreferred = preferred.replace(/-/g, '_')
    const matched = candidates.find((t) => t.toUpperCase().endsWith(normPreferred))
    if (!matched) {
      throw new Error(
        `数据集中未找到与结算账户 "${preferred}" 匹配的账单导出表（现有表: ${candidates.join(', ')}）`
      )
    }
    return matched
  }

  // No preferredBillingId specified: ensure dataset doesn't have ambiguous tables from multiple accounts
  const distinctAccounts = new Set<string>()
  for (const t of candidates) {
    const acct = extractAccountIdFromTable(t)
    if (acct) distinctAccounts.add(acct)
  }
  if (distinctAccounts.size > 1) {
    throw new Error(
      `数据集中存在多个不同结算账户的导出表（${[...distinctAccounts].join(', ')}），请在设置中明确指定账单表名或结算账户 ID 以避免账单错配`
    )
  }

  return candidates[0]
}

// ---------- Waterfall Credit Allocation (No Double Counting) ----------

export interface PromoUsageSlice {
  creditName: string
  usageDate: string
  appliedAmount: number
}

export interface GrantBreakdownItem {
  id: string
  name: string
  total: number
  used: number
  remaining: number
  expiresAt?: string
  expired?: boolean
}

export function allocateCreditsWaterfall(
  grants: CreditGrant[],
  promoSlices: PromoUsageSlice[],
  todayIso: string
): GrantBreakdownItem[] {
  if (!grants.length) return []

  // Clone slices into a mutable chronological pool so each cent of promo deduction is consumed at most once
  const pool = promoSlices
    .filter((s) => s.appliedAmount > 0)
    .map((s) => ({ ...s, remainingPool: s.appliedAmount }))
    .sort((a, b) => a.usageDate.localeCompare(b.usageDate))

  // Process grants with specific creditFilter first, active grants before expired grants, then by earliest expiry date
  const indexed = grants.map((g, idx) => ({
    g,
    idx,
    expired: Boolean(g.expiresAt && g.expiresAt < todayIso)
  }))
  indexed.sort((a, b) => {
    const aHasFilter = Boolean(a.g.creditFilter?.trim()) ? 0 : 1
    const bHasFilter = Boolean(b.g.creditFilter?.trim()) ? 0 : 1
    if (aHasFilter !== bHasFilter) return aHasFilter - bHasFilter
    if (a.expired !== b.expired) return a.expired ? 1 : -1
    const aExp = a.g.expiresAt || '9999-12-31'
    const bExp = b.g.expiresAt || '9999-12-31'
    if (aExp !== bExp) return aExp.localeCompare(bExp)
    return a.idx - b.idx
  })

  const results = new Array<GrantBreakdownItem>(grants.length)

  for (const { g, idx, expired } of indexed) {
    const total = Math.max(0, Number(g.totalAmount) || 0)
    const filter = (g.creditFilter || '').trim().toLowerCase()
    const baseDate = (g.baselineDate || '').trim()

    let used = 0
    let capacity = total

    for (const slice of pool) {
      if (capacity <= 0) break
      if (slice.remainingPool <= 0) continue
      if (baseDate && slice.usageDate < baseDate) continue
      if (g.expiresAt && slice.usageDate > g.expiresAt) continue
      if (filter && !slice.creditName.toLowerCase().includes(filter)) continue

      const take = Math.min(capacity, slice.remainingPool)
      slice.remainingPool -= take
      used += take
      capacity -= take
    }

    const actualUsed = Number(Math.min(total, used).toFixed(6))
    results[idx] = {
      id: g.id,
      name: g.name || '赠金',
      total,
      used: actualUsed,
      remaining: expired ? 0 : Number(Math.max(0, total - actualUsed).toFixed(6)),
      expiresAt: g.expiresAt || undefined,
      expired
    }
  }

  return results
}

export function summarizeCreditGrants(
  grantsBreakdown: GrantBreakdownItem[],
  promoSlices: PromoUsageSlice[]
): { totalCreditGranted: number; totalCreditUsed: number; totalCreditRemaining: number } {
  const totalCreditGranted = Number(grantsBreakdown.reduce((s, g) => s + g.total, 0).toFixed(6))
  const totalCreditUsed =
    grantsBreakdown.length > 0
      ? Number(grantsBreakdown.reduce((s, g) => s + Math.min(g.total, g.used), 0).toFixed(6))
      : Number(promoSlices.reduce((s, r) => s + r.appliedAmount, 0).toFixed(6))
  const totalCreditRemaining = Number(
    grantsBreakdown.reduce((s, g) => s + Math.max(0, g.remaining), 0).toFixed(6)
  )
  return { totalCreditGranted, totalCreditUsed, totalCreditRemaining }
}

/**
 * B4: Compute earliest expiry date strictly across active, unexpired grants with positive remaining balance.
 */
export function computeEarliestActiveExpiry(
  grants: Array<{ expiresAt?: string; remaining?: number; expired?: boolean }>,
  todayIso = new Date().toISOString().slice(0, 10)
): string | null {
  const expiries = grants
    .filter((g) => {
      if (g.expired) return false
      if (!(Number(g.remaining) > 0)) return false
      const exp = g.expiresAt?.trim()
      if (!exp) return false
      return exp >= todayIso
    })
    .map((g) => g.expiresAt!.trim())
    .sort()
  return expiries[0] || null
}

// ---------- Custom Cloud Provider (generic JSON API / manual bookkeeping) ----------

const FORBIDDEN_PATH_KEYS = new Set(['__proto__', 'constructor', 'prototype'])

function parseJsonPath(path?: string): string[] | null {
  const trimmed = (path || '').trim()
  if (!trimmed) return null
  const keys = trimmed.split('.')
  return keys.some((k) => !k || FORBIDDEN_PATH_KEYS.has(k)) ? null : keys
}

/** Read a dot path such as `a.b.0.c`. Only own properties are visited; invalid or missing paths give undefined. */
export function readJsonPath(obj: unknown, path?: string): unknown {
  const keys = parseJsonPath(path)
  if (!keys) return undefined
  let cur: unknown = obj
  for (const key of keys) {
    if (cur === null || typeof cur !== 'object') return undefined
    if (Array.isArray(cur) && !/^\d+$/.test(key)) return undefined
    if (!Object.prototype.hasOwnProperty.call(cur, key)) return undefined
    cur = (cur as Record<string, unknown>)[key]
  }
  return cur
}

/** Parse an API amount: a number, or a string like "1234.5", "1,234.50" or "$12.30". Returns null if not an amount. */
export function parseMoneyValue(v: unknown): number | null {
  if (typeof v === 'number') return Number.isFinite(v) ? v : null
  if (typeof v !== 'string') return null
  const s = v.trim().replace(/^(-?)\s*[$¥￥€£]\s*/, '$1')
  if (!/^[+-]?(\d+|\d{1,3}(,\d{3})+)(\.\d+)?(e[+-]?\d+)?$/i.test(s)) return null
  const n = Number(s.replace(/,/g, ''))
  return Number.isFinite(n) ? n : null
}

/** M-10: Multiply a raw amount by scale and reject Infinity / unreasonable overflow. */
export const MAX_SAFE_MONEY = 1e12

export function scaleMoneyValue(raw: number, scale: number): number | null {
  if (!Number.isFinite(raw) || !Number.isFinite(scale) || scale <= 0) return null
  const scaled = raw * scale
  if (!Number.isFinite(scaled) || Math.abs(scaled) > MAX_SAFE_MONEY) return null
  return scaled
}

/** M-12: Upper bound on auto-refresh interval (7 days) so setInterval never overflows 32-bit signed ms. */
export const MAX_BILLING_REFRESH_MINUTES = 10_080

export function clampBillingRefreshMinutes(minutes: unknown, minMinutes = 5): number {
  const n = Number(minutes)
  if (!Number.isFinite(n) || n <= 0) return 0
  return Math.min(MAX_BILLING_REFRESH_MINUTES, Math.max(minMinutes, Math.round(n)))
}

export function validateCustomHttpUrl(url: string, label: string): string {
  const raw = url.trim()
  if (!isSafeHttpUrl(raw)) throw new Error(`${label} 不合法（仅允许 http:// 或 https:// 地址）`)
  const u = new URL(raw)
  if (u.username || u.password) throw new Error(`${label} 不能内嵌用户名或密码，请改用鉴权密钥字段`)
  return raw
}

const CUSTOM_FIELD_LABELS: Record<keyof CustomBillingFieldMap, string> = {
  monthGrossPath: '本月消费路径',
  monthNetPath: '本月净支出路径',
  cashBalancePath: '现金余额路径',
  creditRemainingPath: '赠金余额路径',
  currencyPath: '币种路径'
}

const CUSTOM_AUTH_TYPES: CustomAuthType[] = ['none', 'bearer', 'header', 'basic']
const RESERVED_AUTH_HEADERS = new Set(['host', 'content-length', 'transfer-encoding', 'connection', 'content-type'])

function optionalAmount(v: unknown, label: string, allowNegative = false): number | undefined {
  if (v === undefined || v === null || v === '') return undefined
  const n = Number(v)
  if (!Number.isFinite(n) || (!allowNegative && n < 0)) throw new Error(`${label} 必须是有效的${allowNegative ? '' : '非负'}数字`)
  return n
}

/**
 * Trim, default and validate custom provider fields.
 * M-11: Blocking validation applies only to fields belonging to the active mode (`api` vs `manual`);
 * hidden draft fields from an inactive mode are safely sanitized without blocking save.
 */
export function normalizeCustomProvider(acc: CloudBillingAccount): CloudBillingAccount {
  const out: CloudBillingAccount = { ...acc }
  out.customProviderName = acc.customProviderName?.trim() || undefined
  out.customProviderColor = acc.customProviderColor?.trim() || undefined
  if (out.customProviderColor && !isHexColor(out.customProviderColor)) {
    throw new Error('自定义厂商颜色格式不合法（请使用 #RRGGBB 形式）')
  }
  out.customConsoleUrl = acc.customConsoleUrl?.trim()
    ? validateCustomHttpUrl(acc.customConsoleUrl, '控制台 URL')
    : undefined
  out.customFetchMode = acc.customFetchMode === 'api' ? 'api' : 'manual'

  const apiActive = out.mode === 'api' && out.customFetchMode === 'api'
  const manualActive = out.mode === 'api' && out.customFetchMode === 'manual'

  // API fields
  if (acc.customApiUrl?.trim()) {
    if (apiActive) {
      out.customApiUrl = validateCustomHttpUrl(acc.customApiUrl, 'API URL')
    } else {
      try {
        out.customApiUrl = validateCustomHttpUrl(acc.customApiUrl, 'API URL')
      } catch {
        out.customApiUrl = undefined
      }
    }
  } else {
    out.customApiUrl = undefined
  }
  out.customApiMethod = acc.customApiMethod === 'POST' ? 'POST' : 'GET'
  out.customApiBody = acc.customApiBody?.trim() || undefined
  out.customAuthType = acc.customAuthType ?? 'none'
  if (!CUSTOM_AUTH_TYPES.includes(out.customAuthType)) {
    if (apiActive) throw new Error('不支持的自定义 API 鉴权方式')
    out.customAuthType = 'none'
  }
  out.customAuthHeaderName = acc.customAuthHeaderName?.trim() || undefined
  if (
    out.customAuthHeaderName &&
    (!/^[A-Za-z0-9!#$%&'*+.^_`|~-]+$/.test(out.customAuthHeaderName) ||
      RESERVED_AUTH_HEADERS.has(out.customAuthHeaderName.toLowerCase()))
  ) {
    if (apiActive) throw new Error(`鉴权 Header 名称不合法: "${out.customAuthHeaderName}"`)
    out.customAuthHeaderName = undefined
  }
  out.customApiSecret = acc.customApiSecret?.trim() || undefined

  if (apiActive) {
    const scale = optionalAmount(acc.customValueScale, '金额缩放系数')
    if (scale === 0) throw new Error('金额缩放系数必须大于 0')
    out.customValueScale = scale ?? 1
  } else {
    const n = Number(acc.customValueScale)
    out.customValueScale = Number.isFinite(n) && n > 0 ? n : 1
  }

  const map: CustomBillingFieldMap = {}
  for (const k of Object.keys(CUSTOM_FIELD_LABELS) as (keyof CustomBillingFieldMap)[]) {
    const path = acc.customFieldMap?.[k]?.trim()
    if (!path) continue
    if (!parseJsonPath(path)) {
      if (apiActive) throw new Error(`${CUSTOM_FIELD_LABELS[k]} 格式不合法: "${path}"（示例: data.items.0.amount）`)
      continue
    }
    map[k] = path
  }
  out.customFieldMap = map

  // Manual bookkeeping fields
  if (manualActive) {
    out.customManualGross = optionalAmount(acc.customManualGross, '手动记账消费金额')
    out.customManualNet = optionalAmount(acc.customManualNet, '手动记账净支出')
    out.customManualCashBalance = optionalAmount(acc.customManualCashBalance, '手动记账现金余额', true)
  } else {
    const parseSilent = (v: unknown, allowNeg = false): number | undefined => {
      if (v === undefined || v === null || v === '') return undefined
      const n = Number(v)
      return Number.isFinite(n) && (allowNeg || n >= 0) ? n : undefined
    }
    out.customManualGross = parseSilent(acc.customManualGross)
    out.customManualNet = parseSilent(acc.customManualNet)
    out.customManualCashBalance = parseSilent(acc.customManualCashBalance, true)
  }
  out.customManualNote = acc.customManualNote?.trim() || undefined
  return out
}

/** Check that a normalized account has everything the generic JSON API fetch needs. */
export function assertCustomApiReady(acc: CloudBillingAccount): void {
  if (!acc.customApiUrl) throw new Error('请填写自定义厂商的 API URL')
  if (acc.customAuthType !== 'none' && !acc.customApiSecret) {
    throw new Error('请填写自定义 API 的鉴权密钥（更换 API 域名、协议或端口后，出于安全考虑需重新填写）')
  }
  const m = acc.customFieldMap || {}
  if (!m.monthGrossPath && !m.monthNetPath && !m.cashBalancePath && !m.creditRemainingPath) {
    throw new Error('请至少配置一个金额字段的 JSON 点路径（本月消费、净支出、现金余额或赠金余额）')
  }
  if (acc.customApiMethod === 'POST' && acc.customApiBody) {
    try {
      JSON.parse(acc.customApiBody)
    } catch {
      throw new Error('自定义 API 请求体不是合法的 JSON')
    }
  }
}

export function buildCustomAuthHeaders(acc: CloudBillingAccount): Record<string, string> {
  const secret = acc.customApiSecret || ''
  switch (acc.customAuthType) {
    case 'bearer':
      return { Authorization: `Bearer ${secret}` }
    case 'header':
      return { [acc.customAuthHeaderName || 'X-API-Key']: secret }
    case 'basic': {
      // A secret without ':' is treated as a username with an empty password (common for API keys)
      const pair = secret.includes(':') ? secret : `${secret}:`
      return { Authorization: `Basic ${Buffer.from(pair, 'utf8').toString('base64')}` }
    }
    default:
      return {}
  }
}

function isHexColor(v: unknown): boolean {
  return typeof v === 'string' && /^#([0-9a-f]{3}|[0-9a-f]{6}|[0-9a-f]{8})$/i.test(v.trim())
}

// ---------- Interactive SSH Terminal Helpers ----------

export const MAX_TERMINALS_PER_VM = 6
export const TERM_FLOW_HIGH_WATER = 100 * 1024
export const TERM_FLOW_LOW_WATER = 50 * 1024

export function clampTerminalSize(cols?: number, rows?: number): { cols: number; rows: number } {
  const c = typeof cols === 'number' && Number.isFinite(cols) && cols > 0 ? Math.round(cols) : 100
  const r = typeof rows === 'number' && Number.isFinite(rows) && rows > 0 ? Math.round(rows) : 30
  return {
    cols: Math.min(500, Math.max(20, c)),
    rows: Math.min(200, Math.max(5, r))
  }
}

export function isValidContainerId(id: string): boolean {
  return /^[0-9a-fA-F]{12,64}$/.test(id.trim())
}

export function buildDockerExecCommand(containerId: string): string {
  const clean = containerId.trim()
  if (!isValidContainerId(clean)) {
    throw new Error('无效的容器 ID（仅允许 12-64 位十六进制字符）')
  }
  return `if docker info >/dev/null 2>&1; then D=docker; else D="sudo -n docker"; fi; exec $D exec -it ${clean} sh -c 'command -v bash >/dev/null 2>&1 && exec bash || exec sh'`
}

/**
 * ACK-based byte flow controller for SSH terminal output.
 * Pauses reading from SSH channel once unacked bytes >= highWater,
 * and resumes once renderer ACKs bring unacked bytes <= lowWater.
 */
export class TerminalFlowController {
  unackedBytes = 0
  paused = false
  readonly highWater: number
  readonly lowWater: number

  constructor(highWater = TERM_FLOW_HIGH_WATER, lowWater = TERM_FLOW_LOW_WATER) {
    this.highWater = highWater
    this.lowWater = lowWater
  }

  onEmit(bytes: number): boolean {
    if (bytes > 0) this.unackedBytes += bytes
    if (!this.paused && this.unackedBytes >= this.highWater) {
      this.paused = true
      return true
    }
    return false
  }

  onAck(bytes: number): boolean {
    if (bytes > 0) this.unackedBytes = Math.max(0, this.unackedBytes - bytes)
    if (this.paused && this.unackedBytes <= this.lowWater) {
      this.paused = false
      return true
    }
    return false
  }
}

// ---------- Host & Service Anomaly Alert Evaluation ----------

export const DEFAULT_VM_ALERT_RULES: VmAlertRules = {
  enabled: false,
  cpuThreshold: 90,
  memThreshold: 90,
  diskThreshold: 85,
  alertOnOffline: true,
  alertOnServiceDown: true
}

/** Keep malformed numeric form fields out of polling timers and alert comparisons. */
export function normalizeSettings(
  input: Partial<Settings> = {},
  proxyDefault: Settings['proxy'] = { type: 'http', host: '127.0.0.1', port: 10808 }
): Settings {
  const integer = (value: unknown, fallback: number, min: number, max: number): number => {
    const n = typeof value === 'string' && value.trim() ? Number(value) : value
    return typeof n === 'number' && Number.isFinite(n)
      ? Math.max(min, Math.min(max, Math.round(n)))
      : fallback
  }
  const flag = (value: unknown, fallback: boolean) => typeof value === 'boolean' ? value : fallback
  const p = input.proxy
  const r = input.vmAlertRules
  const d = DEFAULT_VM_ALERT_RULES
  return {
    proxy: {
      type: p?.type === 'http' || p?.type === 'socks5' || p?.type === 'none' ? p.type : proxyDefault.type,
      host: typeof p?.host === 'string' && p.host.trim() ? p.host.trim() : proxyDefault.host,
      port: integer(p?.port, proxyDefault.port, 1, 65535)
    },
    allowDirectFallback: flag(input.allowDirectFallback, false),
    browserUseProxy: flag(input.browserUseProxy, true),
    closeToTray: flag(input.closeToTray, true),
    launchAtLogin: flag(input.launchAtLogin, false),
    startMinimized: flag(input.startMinimized, false),
    metricsIntervalMs: integer(input.metricsIntervalMs, 1000, 500, 3600000),
    servicesIntervalMs: integer(input.servicesIntervalMs, 5000, 2000, 3600000),
    historyPoints: integer(input.historyPoints, 300, 60, 3600),
    notificationsEnabled: flag(input.notificationsEnabled, true),
    alertCooldownMinutes: integer(input.alertCooldownMinutes, 30, 1, 1440),
    vmAlertRules: {
      enabled: flag(r?.enabled, d.enabled),
      cpuThreshold: integer(r?.cpuThreshold, d.cpuThreshold, 10, 100),
      memThreshold: integer(r?.memThreshold, d.memThreshold, 10, 100),
      diskThreshold: integer(r?.diskThreshold, d.diskThreshold, 10, 100),
      alertOnOffline: flag(r?.alertOnOffline, d.alertOnOffline),
      alertOnServiceDown: flag(r?.alertOnServiceDown, d.alertOnServiceDown)
    }
  }
}

export interface VmAlertPayload {
  key: string
  level: 'warn' | 'critical'
  source: 'vm' | 'service'
  title: string
  body: string
}

export function evaluateVmMetricAlerts(
  vmId: string,
  vmName: string,
  metrics: Metrics,
  rules: VmAlertRules = DEFAULT_VM_ALERT_RULES
): VmAlertPayload[] {
  if (!rules.enabled) return []
  const alerts: VmAlertPayload[] = []

  const cpuPct = Number(metrics.cpu?.percent ?? 0)
  if (rules.cpuThreshold > 0 && cpuPct >= rules.cpuThreshold) {
    alerts.push({
      key: `vm:${vmId}:cpu-high`,
      level: cpuPct >= 95 ? 'critical' : 'warn',
      source: 'vm',
      title: `CPU 负载过高 · ${vmName}`,
      body: `当前 CPU 使用率 ${cpuPct.toFixed(1)}%（阈值 ${rules.cpuThreshold}%）`
    })
  }

  const memPct = Number(metrics.mem?.percent ?? 0)
  if (rules.memThreshold > 0 && memPct >= rules.memThreshold) {
    alerts.push({
      key: `vm:${vmId}:mem-high`,
      level: memPct >= 95 ? 'critical' : 'warn',
      source: 'vm',
      title: `内存使用率过高 · ${vmName}`,
      body: `当前内存使用率 ${memPct.toFixed(1)}%（阈值 ${rules.memThreshold}%）`
    })
  }

  if (rules.diskThreshold > 0 && Array.isArray(metrics.disks) && metrics.disks.length > 0) {
    let worst = metrics.disks[0]
    for (const d of metrics.disks) {
      if ((d.percent ?? 0) > (worst.percent ?? 0)) worst = d
    }
    if ((worst.percent ?? 0) >= rules.diskThreshold) {
      alerts.push({
        key: `vm:${vmId}:disk-high:${worst.mount}`,
        level: worst.percent >= 95 ? 'critical' : 'warn',
        source: 'vm',
        title: `磁盘空间告警 · ${vmName}`,
        body: `挂载点 ${worst.mount} 已使用 ${worst.percent.toFixed(1)}%（阈值 ${rules.diskThreshold}%）`
      })
    }
  }

  return alerts
}

export function evaluateServiceAlerts(
  vmId: string,
  vmName: string,
  services: Service[],
  rules: VmAlertRules = DEFAULT_VM_ALERT_RULES
): VmAlertPayload[] {
  if (!rules.enabled || !rules.alertOnServiceDown) return []
  const alerts: VmAlertPayload[] = []
  for (const svc of services) {
    if (svc.health === 'down') {
      const label = svc.display_name || svc.name
      alerts.push({
        key: `svc:${vmId}:${svc.id}:down`,
        level: 'critical',
        source: 'service',
        title: `服务异常宕机 · ${vmName}`,
        body: `服务「${label}」当前状态为 ${svc.status}（health: down）`
      })
    }
  }
  return alerts
}

// ---------- Redacted Config Export / Import ----------

export interface RedactedExportBundle {
  schema: 'vmmon-export-v1'
  exportedAt: string
  appVersion: string
  note: string
  settings: Settings
  vms: VmConfig[]
  cloudBillingAccounts: CloudBillingAccount[]
}

export function buildRedactedExportBundle(
  settings: Settings,
  vms: VmConfig[],
  cloudBillingAccounts: CloudBillingAccount[],
  appVersion: string
): RedactedExportBundle {
  const safeVms = vms.map((vm) => {
    const clean = redactVm(vm)
    delete clean.hasPassword
    delete clean.hasPassphrase
    delete clean.hasAgentToken
    return clean
  })
  const safeAccounts = cloudBillingAccounts.map((acc) => {
    const clean: CloudBillingAccount = { ...acc }
    for (const k of CLOUD_SECRET_FIELDS) {
      delete clean[k]
    }
    delete clean.hasGcpKey
    delete clean.hasAwsSecret
    delete clean.hasAzureSecret
    delete clean.hasAliyunSecret
    delete clean.hasTencentSecret
    delete clean.hasHuaweiSecret
    delete clean.hasCustomSecret
    return clean
  })
  return {
    schema: 'vmmon-export-v1',
    exportedAt: new Date().toISOString(),
    appVersion,
    note: '本文件已自动脱敏，不包含任何 SSH 密码、私钥、Agent Token 或云厂商 API 密钥。导入后请在对应主机或账单账号中补充凭据。',
    settings: JSON.parse(JSON.stringify(settings)) as Settings,
    vms: safeVms,
    cloudBillingAccounts: safeAccounts
  }
}

const CUSTOM_STRING_KEYS = [
  'customProviderName',
  'customProviderColor',
  'customConsoleUrl',
  'customApiUrl',
  'customApiBody',
  'customAuthHeaderName',
  'customManualNote'
] as const

/** Drop malformed or unsafe custom provider fields from an imported account (mutates), keeping the account itself. */
function sanitizeImportedCustomFields(acc: CloudBillingAccount): void {
  for (const k of CUSTOM_STRING_KEYS) {
    if (typeof acc[k] !== 'string') delete acc[k]
  }
  for (const k of ['customConsoleUrl', 'customApiUrl'] as const) {
    const url = acc[k]
    if (!url) continue
    try {
      acc[k] = validateCustomHttpUrl(url, k)
    } catch {
      delete acc[k]
    }
  }
  if (!isHexColor(acc.customProviderColor)) delete acc.customProviderColor
  const map: unknown = acc.customFieldMap
  if (!map || typeof map !== 'object' || Object.values(map).some((v) => typeof v !== 'string')) {
    delete acc.customFieldMap
  }
  delete acc.hasCustomSecret
  delete acc.clearCustomSecret
}

export function parseImportBundle(rawJson: string): {
  settings?: Partial<Settings>
  vms: VmConfig[]
  cloudBillingAccounts: CloudBillingAccount[]
} {
  let parsed: unknown
  try {
    parsed = JSON.parse(rawJson)
  } catch {
    throw new Error('配置文件不是合法的 JSON 格式')
  }
  if (!parsed || typeof parsed !== 'object') {
    throw new Error('配置文件内容无效')
  }
  const obj = parsed as Record<string, unknown>
  if (obj.schema !== 'vmmon-export-v1') {
    throw new Error(`不支持的配置导出格式（schema=${String(obj.schema || 'unknown')}）`)
  }
  const vms: VmConfig[] = []
  if (Array.isArray(obj.vms)) {
    for (const item of obj.vms) {
      if (!item || typeof item !== 'object') continue
      const v = item as Record<string, unknown>
      if (typeof v.id !== 'string' || typeof v.name !== 'string' || (v.kind !== 'ssh' && v.kind !== 'demo')) continue
      // #6: Strict field allowlist for imported VMs — never permit plaintext secrets or clear*/has* DTO flags
      const authType = v.authType === 'key' || v.authType === 'password' || v.authType === 'agent' ? v.authType : 'key'
      const rawPort = Number(v.port)
      const port = Number.isInteger(rawPort) && rawPort >= 1 && rawPort <= 65535 ? rawPort : 22
      const rawAgentPort = Number(v.agentPort)
      const agentPort = Number.isInteger(rawAgentPort) && rawAgentPort >= 1 && rawAgentPort <= 65535 ? rawAgentPort : 9527
      const clean: VmConfig = sanitizeVmHost({
        id: v.id,
        name: v.name,
        kind: v.kind,
        host: typeof v.host === 'string' ? v.host : '',
        port,
        username: typeof v.username === 'string' ? v.username : '',
        authType,
        privateKeyPath: typeof v.privateKeyPath === 'string' ? v.privateKeyPath : undefined,
        hostFingerprint: typeof v.hostFingerprint === 'string' ? v.hostFingerprint : undefined,
        forwardMode:
          v.forwardMode === 'auto' || v.forwardMode === 'direct' || v.forwardMode === 'exec-relay'
            ? v.forwardMode
            : undefined,
        agentPort,
        gcpProject: typeof v.gcpProject === 'string' ? v.gcpProject : undefined,
        gcpZone: typeof v.gcpZone === 'string' ? v.gcpZone : undefined,
        tags: Array.isArray(v.tags) ? v.tags.filter((t): t is string => typeof t === 'string') : undefined,
        serviceOverrides:
          v.serviceOverrides && typeof v.serviceOverrides === 'object' && !Array.isArray(v.serviceOverrides)
            ? (v.serviceOverrides as VmConfig['serviceOverrides'])
            : undefined
      })
      vms.push(clean)
    }
  }
  const cloudBillingAccounts: CloudBillingAccount[] = []
  const validProviders = new Set(['gcp', 'aws', 'azure', 'aliyun', 'tencent', 'huawei', 'custom'])
  const cloudDtoFlags = [
    'hasGcpKey',
    'clearGcpKey',
    'hasAwsSecret',
    'clearAwsSecret',
    'hasAzureSecret',
    'clearAzureSecret',
    'hasAliyunSecret',
    'clearAliyunSecret',
    'hasTencentSecret',
    'clearTencentSecret',
    'hasHuaweiSecret',
    'clearHuaweiSecret',
    'hasCustomSecret',
    'clearCustomSecret'
  ] as const
  if (Array.isArray(obj.cloudBillingAccounts)) {
    for (const item of obj.cloudBillingAccounts) {
      if (!item || typeof item !== 'object') continue
      const a = item as Record<string, unknown>
      if (typeof a.id !== 'string' || typeof a.name !== 'string' || !validProviders.has(String(a.provider))) continue
      const clean: CloudBillingAccount = {
        ...(a as unknown as CloudBillingAccount),
        autoRefreshMinutes: clampBillingRefreshMinutes(a.autoRefreshMinutes, a.provider === 'aws' ? 60 : 5),
        creditGrants: Array.isArray(a.creditGrants) ? (a.creditGrants as CreditGrant[]) : []
      }
      for (const k of CLOUD_SECRET_FIELDS) delete clean[k]
      for (const k of cloudDtoFlags) delete clean[k]
      sanitizeImportedCustomFields(clean)
      cloudBillingAccounts.push(clean)
    }
  }
  const settings = obj.settings && typeof obj.settings === 'object' ? (obj.settings as Partial<Settings>) : undefined
  return { settings, vms, cloudBillingAccounts }
}

// ---------- Windows Login Item Migration (B7/B8) ----------

export interface LoginItemCall {
  openAtLogin: boolean
  enabled?: boolean
  name?: string
  path?: string
  args?: string[]
}

export interface LoginItemState {
  openAtLogin: boolean
  launchItems?: { name?: string; path?: string; enabled?: boolean; scope?: string }[]
}

/**
 * Resolve the executable path to register in Windows Run key, preferring the real
 * portable wrapper exe over Electron's temporary extraction directory.
 */
export function resolveLoginItemPath(execPath: string, portableExecPath?: string): string {
  return portableExecPath || execPath
}

/**
 * Migrate Windows login-item registry entry after B8 changed the AppUserModelId to
 * `com.klind.vmmon`, without overriding a user who disabled VMMon in Task Manager.
 * Only runs for packaged builds on Windows:
 * 1. Inspects `launchItems` before removal to see if the legacy entry was disabled in Task Manager.
 * 2. Removes the legacy `electron.app.<name>` entry (case-insensitive in HKCU\...\Run).
 * 3. If `launchAtLogin` is enabled, checks `getLoginItemSettings({ path, args })`; if `openAtLogin`
 *    is already true, leaves it untouched, otherwise registers it (with `enabled: false` if the
 *    migrated legacy entry was disabled).
 */
export function syncWindowsStartupLoginItem(opts: {
  platform: string
  isPackaged: boolean
  appName: string
  execPath: string
  portableExecPath?: string
  settings: Pick<Settings, 'launchAtLogin' | 'startMinimized'>
  getLoginItemSettings: (query: { path: string; args: string[] }) => LoginItemState
  setLoginItemSettings: (s: LoginItemCall) => void
}): void {
  if (opts.platform !== 'win32' || !opts.isPackaged) return
  const path = resolveLoginItemPath(opts.execPath, opts.portableExecPath)
  const args = opts.settings.startMinimized ? ['--minimized'] : []

  const legacyNames: string[] = []
  const addLegacy = (name: string): void => {
    if (!name) return
    if (!legacyNames.some((n) => n.toLowerCase() === name.toLowerCase())) {
      legacyNames.push(name)
    }
  }
  addLegacy(`electron.app.${opts.appName}`)
  addLegacy('electron.app.vmmon')
  const legacyLower = new Set(legacyNames.map((n) => n.toLowerCase()))

  const before = opts.getLoginItemSettings({ path, args })
  const legacyDisabled = (before.launchItems || []).some(
    (item) =>
      (item.scope === undefined || item.scope === 'user') &&
      legacyLower.has((item.name || '').toLowerCase()) &&
      item.enabled === false
  )

  for (const name of legacyNames) {
    opts.setLoginItemSettings({ openAtLogin: false, name })
  }

  if (!opts.settings.launchAtLogin) return

  const current = opts.getLoginItemSettings({ path, args })
  if (current.openAtLogin) return

  const next: LoginItemCall = { openAtLogin: true, path, args }
  if (legacyDisabled) next.enabled = false
  opts.setLoginItemSettings(next)
}
