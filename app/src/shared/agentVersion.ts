export const EXPECTED_AGENT_VERSION = '0.3.10'

export function parseSemverTuple(v?: string | null): [number, number, number] | null {
  if (!v || typeof v !== 'string') return null
  const m = /^v?(\d+)\.(\d+)\.(\d+)/i.exec(v.trim())
  if (!m) return null
  return [Number(m[1]), Number(m[2]), Number(m[3])]
}

export function compareSemver(a?: string | null, b?: string | null): number {
  const pa = parseSemverTuple(a)
  const pb = parseSemverTuple(b)
  if (!pa && !pb) return 0
  if (!pa) return -1
  if (!pb) return 1
  for (let i = 0; i < 3; i++) {
    if (pa[i] !== pb[i]) return pa[i] < pb[i] ? -1 : 1
  }
  return 0
}

export function isAgentOutdated(remoteVersion?: string | null, expected = EXPECTED_AGENT_VERSION): boolean {
  if (!remoteVersion) return false
  if (/-demo$/i.test(remoteVersion.trim())) return false
  return compareSemver(remoteVersion, expected) < 0
}
