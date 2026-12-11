import type { H3Event } from 'h3'
import { z } from 'zod'
import { format, endOfWeek, subWeeks } from 'date-fns'

// Last full week, so the current year cache key only changes once a week
export function downloadsUntil() {
  return format(endOfWeek(subWeeks(new Date(), 1)), 'yyyy-MM-dd')
}

export async function fetchDownloadsSummary(event: H3Event, pkg: string) {
  const downloads = await fetchNpmDownloads(event, pkg, downloadsUntil())
  const total = Object.values(downloads).reduce((acc, amount) => acc + amount, 0)
  return { name: pkg, total, downloads }
}

/**
 * Runs `fetchOne` for each package of the `a+b+c` route param and returns one object
 * for a single package or an array otherwise. Packages that fail are left out; when all
 * of them fail, the error is 404 only if every package was not found.
 */
export async function forEachPackage<T>(event: H3Event, fetchOne: (pkg: string) => Promise<T>): Promise<T | T[]> {
  const { pkg } = await getValidatedRouterParams(event, z.object({
    pkg: z.string().toLowerCase(),
  }).parse)
  const packages = pkg.split('+').map(p => p.trim()).filter(Boolean)

  const results = await Promise.allSettled(packages.map(fetchOne))
  const found = results.flatMap(result => result.status === 'fulfilled' ? [result.value] : [])

  if (found.length === 0) {
    const errors = results.map(result => result.status === 'rejected' ? result.reason : undefined)
    const upstream = errors.find(error => error?.statusCode !== 404)
    throw upstream
      ? createError({ statusCode: 503, message: upstream.message || 'npm is not responding' })
      : createError({ statusCode: 404, message: 'No packages found' })
  }

  return found.length === 1 ? found[0]! : found
}
