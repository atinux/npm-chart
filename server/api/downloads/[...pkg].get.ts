export default eventHandler(event => forEachPackage(event, pkg => fetchDownloadsSummary(event, pkg)))
