export default eventHandler(event => forEachPackage(event, packages => fetchPackagesMeta(event, packages)))
