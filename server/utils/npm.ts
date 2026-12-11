import type { H3Event } from 'h3'

type NpmManifest = {
  name: string
  description?: string
  version: string
  homepage?: string
}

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

export const fetchNpmDownloads = defineCachedFunction(async (event: H3Event, pkg: string, until: string) => {
  const res = await $fetch<Record<string, Record<string, number>>>('https://npm-stat.com/api/download-counts', {
    query: {
      package: pkg,
      from: '2010-01-01',
      until
    }
  })
  const data = res[pkg]

  // Remove first entries with 0
  for (const date in data) {
    if (data[date]! > 0) {
      return data
    }
    delete data[date]
  }
  return data
}, {
  group: 'npm',
  name: 'downloads',
  getKey: (_event, pkg, until) => `${pkg}-${until}`,
  maxAge: 60 * 60 * 24 * 30, // 1 month
})