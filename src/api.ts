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

type ReleaseState = { id: number; draft: boolean; immutable?: boolean }

async function findRelease(octokit: Octokit, tag: string): Promise<ReleaseState | undefined> {
  try {
    const { data } = await octokit.rest.repos.getReleaseByTag({ ...github.context.repo, tag })
    return data
  } catch (error) {
    if (!(error instanceof Error && 'status' in error && error.status === 404)) throw error
  }

  // Listing releases with write access also finds drafts from previous runs.
  const releases = await octokit.paginate(octokit.rest.repos.listReleases, { ...github.context.repo, per_page: 100 })
  return releases.find(release => release.tag_name === tag)
}

export async function getOrMakeRelease(octokit: Octokit, tag: string): Promise<ReleaseState> {
  const existing = await findRelease(octokit, tag)
  if (existing) return existing

  core.info(`Creating draft release ${tag}`)
  try {
    const { data } = await octokit.rest.repos.createRelease({
      ...github.context.repo,
      tag_name: tag,
      target_commitish: github.context.sha,
      draft: true
    })
    return data
  } catch (error) {
    // Another package may have created the release while this job was looking it up.
    const raced = await findRelease(octokit, tag)
    if (raced) return raced
    throw error
  }
}
