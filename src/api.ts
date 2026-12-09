import * as github from '@actions/github'
import * as core from '@actions/core'

import * as node_os from 'os'

/** Authenticated Github client */
export type Octokit = ReturnType<typeof github.getOctokit>

export const QPM_EXECUTABLE_NAME = 'qpm2'

/** OS + arch suffix used by QPM.CLI builds, e.g. `linux-x64` */
export function getQPM_PlatformSuffix(platform: string = node_os.platform(), arch: string = node_os.arch()): string {
  let os = platform
  if (os === 'win32') os = 'windows'
  if (os === 'darwin') os = 'macos'

  return `${os}-${arch}`
}

/** Workflow artifact name of QPM.CLI's `Cargo Build`, e.g. `qpm2-linux-x64` */
export function getQPM_ArtifactExecutableName(platform?: string, arch?: string): string {
  return `${QPM_EXECUTABLE_NAME}-${getQPM_PlatformSuffix(platform, arch)}`
}

/** Release asset name, e.g. `qpm2-linux-x64.zip` */
export function getQPM_ReleaseExecutableName(platform?: string, arch?: string): string {
  return `${getQPM_ArtifactExecutableName(platform, arch)}.zip`
}

async function findReleaseId(octokit: Octokit, releaseTag: string): Promise<number | undefined> {
  try {
    const release = await octokit.rest.repos.getReleaseByTag({
      tag: releaseTag,
      ...github.context.repo
    })
    return release.data.id
  } catch (e) {
    if (!(e instanceof Error && 'status' in e && e.status === 404)) throw e
    return undefined
  }
}

async function findDraftReleaseId(octokit: Octokit, releaseTag: string): Promise<number | undefined> {
  // The release-by-tag endpoint only returns published releases.
  const releases = await octokit.paginate(octokit.rest.repos.listReleases, github.context.repo)
  return releases.find(release => release.draft && release.tag_name === releaseTag)?.id
}

/** Get the release for the tag, creating it if missing. */
export async function getOrMakeRelease(octokit: Octokit, releaseTag: string, draft = false): Promise<number> {
  const existing = await findReleaseId(octokit, releaseTag)
  if (draft && existing !== undefined) {
    throw new Error(`Release ${releaseTag} is already published. Use a new tag to upload new assets.`)
  }
  if (existing !== undefined) return existing

  if (draft) {
    const existingDraft = await findDraftReleaseId(octokit, releaseTag)
    if (existingDraft !== undefined) return existingDraft
  }

  core.info(`Creating ${draft ? 'draft ' : ''}release ${releaseTag}`)
  try {
    const release = await octokit.rest.repos.createRelease({
      tag_name: releaseTag,
      draft,
      // tag the commit being built rather than the default branch head
      target_commitish: github.context.sha,
      ...github.context.repo
    })
    return release.data.id
  } catch (e) {
    // Mutable releases can be shared by several packages publishing concurrently.
    if (!draft) {
      const raced = await findReleaseId(octokit, releaseTag)
      if (raced !== undefined) return raced
    }
    throw e
  }
}
