import type { H3Event } from 'h3'
import { z } from 'zod'
import { format, endOfWeek, subWeeks } from 'date-fns'

// Last full week, so the current year cache key only changes once a week
export function downloadsUntil() {
  return format(endOfWeek(subWeeks(new Date(), 1)), 'yyyy-MM-dd')
}

export function fetchPackagesMeta(event: H3Event, packages: string[]) {
  return Promise.all(packages.map(pkg => fetchNpmPackage(event, pkg).catch((error: Error) => error)))
}

export async function fetchDownloadsSummaries(packages: string[]) {
  const downloads = await fetchNpmDownloads(packages, downloadsUntil())
  return packages.map((pkg) => {
    const days = downloads[pkg]!
    if (days instanceof Error) return days
    const total = Object.values(days).reduce((acc, amount) => acc + amount, 0)
    return { name: pkg, total, downloads: days }
  })
}

/**
 * Runs `fetchAll` on the packages of the `a+b+c` route param, which answers with a result
 * or an error per package, and returns one object for a single package or an array otherwise.
 * Packages that fail are left out; when all of them fail, the error is 404 only if every
 * package was not found.
 */
export async function forEachPackage<T>(event: H3Event, fetchAll: (packages: string[]) => Promise<Array<T | Error>>): Promise<T | T[]> {
  const { pkg } = await getValidatedRouterParams(event, z.object({
    pkg: z.string().toLowerCase(),
  }).parse)
  const packages = pkg.split('+').map(p => p.trim()).filter(Boolean)

  const results = await fetchAll(packages)
  const found = results.filter((result): result is T => !(result instanceof Error))

  if (found.length === 0) {
    const upstream = results.find(error => (error as { statusCode?: number }).statusCode !== 404) as Error | undefined
    throw upstream
      ? createError({ statusCode: 503, message: upstream.message || 'npm is not responding' })
      : createError({ statusCode: 404, message: 'No packages found' })
  }

  return found.length === 1 ? found[0]! : found
}
