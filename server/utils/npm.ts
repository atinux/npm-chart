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

const hasDownloads = (days: DailyDownloads) => Object.values(days).some(Boolean)

async function fetchNpmStatRange(pkg: string, start: string, end: string): Promise<DailyDownloads> {
  const res = await $fetch<Record<string, DailyDownloads>>('https://npm-stat.com/api/download-counts', {
    query: { package: pkg, from: start, until: end },
    timeout: 8000,
  }).catch(() => {
    throw upstreamError('Download counts are not available right now')
  })
  if (!res[pkg]) {
    throw upstreamError('Download counts are not available right now')
  }
  return res[pkg]
}

async function fetchRange(_event: H3Event, pkg: string, start: string, end: string): Promise<DailyDownloads> {
  const res = await $fetch<{ downloads: Array<{ day: string, downloads: number }> }>(`https://api.npmjs.org/downloads/range/${start}:${end}/${pkg}`, {
    timeout: 4000,
    retry: 2,
    retryDelay: 500,
  })
  return Object.fromEntries(res.downloads.map(({ day, downloads }) => [day, downloads]))
}

const cacheOptions = {
  group: 'npm',
  getKey: (_event: H3Event, pkg: string, start: string, end: string) => `${pkg}-${start}-${end}`,
}

// A finished year never changes
const fetchNpmDownloadsYear = defineCachedFunction(fetchRange, {
  ...cacheOptions,
  name: 'downloads-year',
  maxAge: 60 * 60 * 24 * 365,
})

// The current year ends at `until`, so its key moves every week
const fetchNpmDownloadsCurrentYear = defineCachedFunction(fetchRange, {
  ...cacheOptions,
  name: 'downloads-current-year',
  maxAge: 60 * 60 * 24 * 30,
})

export function fetchNpmDownloadsRange(event: H3Event, pkg: string, start: string, end: string) {
  return end.endsWith('-12-31')
    ? fetchNpmDownloadsYear(event, pkg, start, end)
    : fetchNpmDownloadsCurrentYear(event, pkg, start, end)
}

// Only npm responses are cached; the npm-stat fallback is refetched until npm answers again
async function fetchYear(event: H3Event, pkg: string, start: string, end: string) {
  try {
    return { days: await fetchNpmDownloadsRange(event, pkg, start, end), fallback: false }
  }
  catch (error) {
    if (isNotFound(error)) {
      throw createError({ statusCode: 404, message: 'Package not found' })
    }
    return { days: await fetchNpmStatRange(pkg, start, end), fallback: true }
  }
}

// npm keeps download counts from 2015-01-10 and serves at most 18 months per request
const NPM_DOWNLOADS_START = '2015-01-10'
const FIRST_YEAR = 2015
const YEARS_IN_FLIGHT = 4

export async function fetchNpmDownloads(event: H3Event, pkg: string, until: string) {
  const years: DailyDownloads[] = []
  let year = Number(until.slice(0, 4))
  while (year >= FIRST_YEAR) {
    const batch: ReturnType<typeof fetchYear>[] = []
    for (; batch.length < YEARS_IN_FLIGHT && year >= FIRST_YEAR; year--) {
      const start = year === FIRST_YEAR ? NPM_DOWNLOADS_START : `${year}-01-01`
      const end = `${year}-12-31` < until ? `${year}-12-31` : until
      batch.push(fetchYear(event, pkg, start, end))
    }
    for (const { days, fallback } of await Promise.all(batch)) {
      // npm-stat sometimes answers with zeros; trust an empty year only before the package's first downloads
      const newerYearStartsEmpty = Object.values(years.at(-1) ?? {})[0] === 0
      if (fallback && !hasDownloads(days) && !newerYearStartsEmpty) {
        throw upstreamError('Download counts are not available right now')
      }
      years.push(days)
    }
    // The package did not exist yet in the oldest year of this batch
    if (!hasDownloads(years.at(-1)!)) {
      break
    }
  }

  const data: DailyDownloads = {}
  let started = false
  for (const days of years.reverse()) {
    for (const day in days) {
      // Skip the leading days with no downloads
      started ||= days[day]! > 0
      if (started) {
        data[day] = days[day]!
      }
    }
  }
  return data
}
