import type { H3Event } from 'h3'

type NpmManifest = {
  name: string
  description?: string
  version: string
  homepage?: string
}

type DailyDownloads = Record<string, number>

function isNotFound(error: unknown) {
  return (error as { statusCode?: number })?.statusCode === 404
}

function upstreamError(message: string) {
  return createError({ statusCode: 503, message })
}

// https://hub.nuxt.com/docs/features/cache#server-functions-caching
export const fetchNpmPackage = defineCachedFunction(async (_event: H3Event, pkg: string) => {
  // The `latest` manifest is a few KB, the full packument can weigh several MB
  const res = await $fetch<NpmManifest>(`https://registry.npmjs.org/${pkg}/latest`, {
    timeout: 3000,
    retry: 1,
  }).catch((error) => {
    throw isNotFound(error)
      ? createError({ statusCode: 404, message: 'Package not found' })
      : upstreamError('The npm registry is not responding')
  })
  return {
    name: res.name,
    description: res.description,
    version: res.version,
    homepage: res.homepage,
  }
}, {
  group: 'npm',
  name: 'package',
  getKey: (_event, pkg) => pkg,
  maxAge: 60 * 60, // 1 hour
})

type NpmRange = { downloads: Array<{ day: string, downloads: number }> }

// npm keeps download counts from 2015-01-10; a bulk lookup covers at most a year
const NPM_DOWNLOADS_START = '2015-01-10'
const FIRST_YEAR = 2015
// npm answers 429 to an IP after about 20 quick requests, so stay well below that
const REQUESTS_IN_FLIGHT = 4
const DAY = 60 * 60 * 24

const hasDownloads = (days: DailyDownloads) => Object.values(days).some(Boolean)
const toDays = (res: NpmRange): DailyDownloads => Object.fromEntries(res.downloads.map(({ day, downloads }) => [day, downloads]))

// Counts for one year: a package missing from npm is null; a request npm refuses leaves its packages out
async function fetchNpmRange(packages: string[], start: string, end: string): Promise<Record<string, DailyDownloads | null>> {
  // No retry: npm refuses retries too once it rate limits, and npm-stat covers what fails
  const fetchRange = <T>(names: string) => $fetch<T>(`https://api.npmjs.org/downloads/range/${start}:${end}/${names}`, { timeout: 4000, retry: 0 })

  // One request for every unscoped package, one per scoped package, which bulk lookups refuse
  const unscoped = packages.filter(pkg => !pkg.startsWith('@'))
  const requests = packages.filter(pkg => pkg.startsWith('@')).map(pkg => [pkg])
  // npm caps a bulk lookup at 128 packages
  for (let i = 0; i < unscoped.length; i += 128) {
    requests.push(unscoped.slice(i, i + 128))
  }

  const results = await Promise.all(requests.map(async (names) => {
    try {
      if (names.length === 1) {
        const res = await fetchRange<NpmRange>(names[0]!).catch((error) => {
          if (isNotFound(error)) return null
          throw error
        })
        return [[names[0]!, res && toDays(res)]] as const
      }
      const res = await fetchRange<Record<string, NpmRange | null>>(names.join(','))
      return names.map(pkg => [pkg, res[pkg] ? toDays(res[pkg]) : null] as const)
    }
    catch {
      return []
    }
  }))
  return Object.fromEntries(results.flat())
}

// Each package and year is cached on its own so comparisons reuse what single pages fetched
async function fetchYear(packages: string[], start: string, end: string) {
  const storage = useStorage('cache')
  const key = (pkg: string) => `npm:downloads:${pkg}:${start}:${end}`
  const days: Record<string, DailyDownloads | null> = {}
  await Promise.all(packages.map(async (pkg) => {
    const cached = await storage.getItem<DailyDownloads>(key(pkg)).catch(() => null)
    if (cached) days[pkg] = cached
  }))

  const missing = packages.filter(pkg => !(pkg in days))
  if (missing.length) {
    const fetched = await fetchNpmRange(missing, start, end)
    // A finished year never changes; the current one ends at `until`, so its key moves every week
    const ttl = end.endsWith('-12-31') ? 365 * DAY : 30 * DAY
    await Promise.all(Object.entries(fetched).map(([pkg, pkgDays]) => pkgDays
      && storage.setItem(key(pkg), pkgDays, { ttl }).catch(() => {}),
    ))
    Object.assign(days, fetched)
  }
  return days
}

// One request for every package that npm did not answer for, over the whole history
async function fetchNpmStat(packages: string[], until: string): Promise<Record<string, DailyDownloads>> {
  return $fetch<Record<string, DailyDownloads>>('https://npm-stat.com/api/download-counts', {
    query: { package: packages, from: NPM_DOWNLOADS_START, until },
    timeout: 8000,
  }).catch(() => ({}))
}

function trimLeadingZeros(days: DailyDownloads) {
  const data: DailyDownloads = {}
  let started = false
  for (const day in days) {
    started ||= days[day]! > 0
    if (started) {
      data[day] = days[day]!
    }
  }
  return data
}

/**
 * Daily downloads of each package up to `until`, newest year first, so that a package
 * stops at the first year it had no downloads. Not found packages map to a 404 error and
 * packages neither npm nor npm-stat answered for to a 503 error.
 */
export async function fetchNpmDownloads(packages: string[], until: string): Promise<Record<string, DailyDownloads | Error>> {
  const years: Record<string, DailyDownloads[]> = {}
  const notFound = new Set<string>()
  const failed = new Set<string>()
  let active = [...new Set(packages)]
  let year = Number(until.slice(0, 4))

  while (active.length && year >= FIRST_YEAR) {
    const requestsPerYear = active.filter(pkg => pkg.startsWith('@')).length + (active.some(pkg => !pkg.startsWith('@')) ? 1 : 0)
    const batch: ReturnType<typeof fetchYear>[] = []
    for (; batch.length < Math.max(1, Math.floor(REQUESTS_IN_FLIGHT / requestsPerYear)) && year >= FIRST_YEAR; year--) {
      const start = year === FIRST_YEAR ? NPM_DOWNLOADS_START : `${year}-01-01`
      const end = `${year}-12-31` < until ? `${year}-12-31` : until
      batch.push(fetchYear(active, start, end))
    }

    for (const days of await Promise.all(batch)) {
      for (const pkg of active) {
        if (notFound.has(pkg) || failed.has(pkg)) continue
        const pkgDays = days[pkg]
        if (pkgDays === undefined) failed.add(pkg)
        else if (pkgDays === null) notFound.add(pkg)
        else (years[pkg] ||= []).push(pkgDays)
      }
    }
    // A package whose oldest year so far had no downloads did not exist before it
    active = active.filter(pkg => !notFound.has(pkg) && !failed.has(pkg) && hasDownloads(years[pkg]!.at(-1)!))
  }

  // npm-stat is not cached, so it is asked again until npm answers
  const fallback = failed.size ? await fetchNpmStat([...failed], until) : {}
  const unavailable = createError({ statusCode: 503, message: 'Download counts are not available right now' })

  return Object.fromEntries(packages.map((pkg) => {
    if (failed.has(pkg)) {
      // npm-stat sometimes answers with zeros or nothing, which would hide a package
      const days = fallback[pkg]
      return [pkg, days && hasDownloads(days) ? trimLeadingZeros(days) : unavailable]
    }
    if (notFound.has(pkg) && !years[pkg]) {
      return [pkg, createError({ statusCode: 404, message: 'Package not found' })]
    }
    return [pkg, trimLeadingZeros(Object.assign({}, ...years[pkg]!.toReversed()))]
  }))
}

