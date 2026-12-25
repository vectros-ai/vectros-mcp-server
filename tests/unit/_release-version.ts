/**
 * The release a build belongs to. A staging build or a release candidate gets its own version in package.json before it is
 * built and tested (`1.2.3-staging.<commit>`, `1.2.3-rc.1`, `1.2.3-next`), while server.json, the .mcpb manifest and smithery.yaml keep
 * naming the release.
 */
export function releaseVersion(version: string): string {
  return version.replace(/^(\d+\.\d+\.\d+)-[0-9A-Za-z.-]+$/, '$1');
}
