// Metadata and downloads in one response, for the OG images and the embed page
export default eventHandler(event => forEachPackage(event, async (packages) => {
  const [metas, summaries] = await Promise.all([
    fetchPackagesMeta(event, packages),
    fetchDownloadsSummaries(packages),
  ])
  return packages.map((_, i) => {
    const meta = metas[i]!
    const summary = summaries[i]!
    if (meta instanceof Error) return meta
    if (summary instanceof Error) return summary
    return { ...meta, total: summary.total, downloads: summary.downloads }
  })
}))
