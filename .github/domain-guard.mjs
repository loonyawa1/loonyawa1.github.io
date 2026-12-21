// Domain guard for the Loonyawa site (owner 21.12: «если я не смогу оплатить домен или забуду — чтоб все сайты
// перепрыгнули на старую гит-ссылку»). Runs in GitHub Actions of the public repo loonyawa1/loonyawa1.github.io
// (every 6 hours and after each publish). No libraries: Node's own fetch.
//
//   domain healthy  -> CNAME file present, the page's own links (og:url, canonical, og:image) on https://loonyawa.site
//   domain gone     -> CNAME file removed, links on https://loonyawa1.github.io — GitHub then serves the site (and the
//                      project sites like /mgnovenie) at the github.io address again, without the redirect to the domain
//
// "Gone" only on clear signs: the registry says the domain is not registered, expired, on hold or about to be deleted,
// or BOTH public resolvers (Google, Cloudflare) answer without GitHub's addresses. A network hiccup changes nothing.
// When the domain is paid again and points to GitHub, the guard switches back by itself.
// Reminders: an issue in this repo 30 and 7 days before the expiry (GitHub emails the owner), and when it switches.
//
// Writes the decision to GITHUB_OUTPUT (mode=domain|github|keep) and .github/domain-status.json; the workflow commits.

import { existsSync, readFileSync, writeFileSync, appendFileSync, unlinkSync } from 'node:fs'

const DOMAIN = process.env.GUARD_DOMAIN || 'loonyawa.site' // the override is only for tests
const GH = 'loonyawa1.github.io'
const GITHUB_IPS = ['185.199.108.153', '185.199.109.153', '185.199.110.153', '185.199.111.153']
const BAD = ['redemption period', 'pending delete', 'client hold', 'server hold', 'inactive', 'pending restore']
const PAGES = ['index.html', '404.html']
const dry = process.argv.includes('--dry')

const log = (...a) => console.log('[guard]', ...a)
const out = (k, v) => process.env.GITHUB_OUTPUT && appendFileSync(process.env.GITHUB_OUTPUT, `${k}=${v}\n`)

async function get(url, headers = {}) {
  for (let i = 0; i < 3; i++) {
    try {
      const r = await fetch(url, { headers, signal: AbortSignal.timeout(15000) })
      return { status: r.status, body: await r.text() }
    } catch (e) {
      if (i === 2) return { status: 0, error: String(e) }
      await new Promise((r) => setTimeout(r, 3000))
    }
  }
}

/** Registry (RDAP of the .site zone): registered? expiry? bad status? null = could not ask. */
async function registry() {
  const r = await get(`https://rdap.radix.host/rdap/domain/${DOMAIN}`)
  if (r.status === 404) return { registered: false }
  if (r.status !== 200) return null
  try {
    const j = JSON.parse(r.body)
    const exp = (j.events || []).find((e) => e.eventAction === 'expiration')?.eventDate
    const status = (j.status || []).map((s) => s.toLowerCase())
    return { registered: true, expires: exp ? new Date(exp) : null, status }
  } catch {
    return null
  }
}

/** Apex A records from one DNS-over-HTTPS resolver. null = could not ask; [] = no such name / no records. */
async function aRecords(url) {
  const r = await get(url, { accept: 'application/dns-json' })
  if (r.status !== 200) return null
  try {
    const j = JSON.parse(r.body)
    if (j.Status === 3) return []
    if (j.Status !== 0) return null
    return (j.Answer || []).filter((a) => a.type === 1).map((a) => a.data)
  } catch {
    return null
  }
}

const reg = await registry()
const dnsG = await aRecords(`https://dns.google/resolve?name=${DOMAIN}&type=A`)
const dnsC = await aRecords(`https://cloudflare-dns.com/dns-query?name=${DOMAIN}&type=A`)
const now = new Date()
const daysLeft = reg?.expires ? Math.floor((reg.expires - now) / 86400000) : null
const pointsHere = (a) => a !== null && a.some((ip) => GITHUB_IPS.includes(ip))
const pointsAway = (a) => a !== null && !a.some((ip) => GITHUB_IPS.includes(ip))

const reasons = []
if (reg && !reg.registered) reasons.push('the registry says the domain is not registered')
if (reg?.registered && daysLeft !== null && daysLeft < 0) reasons.push(`expired ${-daysLeft} day(s) ago`)
if (reg?.registered && reg.status.some((s) => BAD.includes(s))) reasons.push(`registry status: ${reg.status.join(', ')}`)
if (pointsAway(dnsG) && pointsAway(dnsC)) reasons.push(`DNS no longer points to GitHub (${(dnsG || []).join(' ') || 'no records'})`)

const healthy = reg?.registered === true && daysLeft !== null && daysLeft >= 0 && !reg.status.some((s) => BAD.includes(s)) && (pointsHere(dnsG) || pointsHere(dnsC))
const current = existsSync('CNAME') ? 'domain' : 'github'
let want = 'keep'
if (reasons.length) want = 'github'
else if (healthy) want = 'domain'

log(`registry: ${reg ? JSON.stringify({ ...reg, expires: reg.expires?.toISOString() }) : 'no answer'}`)
log(`dns google: ${JSON.stringify(dnsG)}, cloudflare: ${JSON.stringify(dnsC)}`)
log(`days left: ${daysLeft}, current: ${current}, want: ${want}${reasons.length ? ` (${reasons.join('; ')})` : ''}`)

let mode = 'keep'
if (want !== 'keep' && want !== current) {
  mode = want
  if (!dry) {
    const from = want === 'domain' ? `https://${GH}` : `https://${DOMAIN}`
    const to = want === 'domain' ? `https://${DOMAIN}` : `https://${GH}`
    for (const f of PAGES) if (existsSync(f)) writeFileSync(f, readFileSync(f, 'utf8').split(from + '/').join(to + '/'))
    if (want === 'domain') writeFileSync('CNAME', DOMAIN + '\n')
    else if (existsSync('CNAME')) unlinkSync('CNAME')
  }
  log(`SWITCH -> ${want}`)
}

// status file: lets the workflow keep the repo "active" (GitHub pauses schedules after 60 quiet days)
const status = { checked: now.toISOString().slice(0, 10), mode: mode === 'keep' ? current : mode, daysLeft, expires: reg?.expires?.toISOString().slice(0, 10) ?? null }
if (!dry) writeFileSync('.github/domain-status.json', JSON.stringify(status, null, 2) + '\n')

out('mode', mode)
out('days', daysLeft ?? '')
out('reason', reasons.join('; ').replace(/\n/g, ' '))
out('remind', daysLeft !== null && daysLeft >= 0 && daysLeft <= 30 ? (daysLeft <= 7 ? 'soon' : 'month') : '')
