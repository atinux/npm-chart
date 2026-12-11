// Metadata and downloads in one response, for the OG images and the embed page
export default eventHandler(event => forEachPackage(event, async (pkg) => {
  const [meta, { total, downloads }] = await Promise.all([
    fetchNpmPackage(event, pkg),
    fetchDownloadsSummary(event, pkg),
  ])
  return { ...meta, total, downloads }
}))
