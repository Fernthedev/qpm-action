import * as core from '@actions/core'
import * as github from '@actions/github'
import * as cache from '@actions/cache'
import * as fs from 'fs'
import * as fsAsync from 'fs/promises'
import * as path from 'path'
import * as crypto from 'crypto'

import { QPM_COMMAND_CACHE_PATH, QPM_COMMAND_RESTORE } from './constants.js'
import { PublishMode, getActionParameters, githubExecAsync } from './utils.js'
import { downloadQpm } from './qpm.js'
import { QPM_JSON, QPM_SHARED_JSON, QPMPackage, readQPM, writeQPM } from './qpm_file.js'
import { preparePublish, publishRun } from './publish.js'
import stripAnsi from 'strip-ansi'

/**
 * Save a cache entry, skipping paths that do not exist on disk.
 *
 * `cache.saveCache` throws when none of its paths exist (e.g. the QPM cache folder
 * was never populated because `restore` was disabled and nothing downloaded into
 * it). The cache is only an optimization, so the save is skipped in that case
 * instead of failing the whole action.
 */
async function saveCacheIfExists(paths: string[], key: string): Promise<void> {
  const existing = paths.filter(p => fs.existsSync(p))
  if (existing.length === 0) {
    core.info(`Skipping cache save for ${key}: no paths to cache exist`)
    return
  }
  await cache.saveCache(existing, key)
}

/**
 * Resolve the NDK required by qpm2.json, downloading it if necessary.
 * Does nothing if no NDK is specified. An installed NDK satisfying the requirement is reused
 */
export async function resolveNDK(
  qpmBinaryPath: string,
  qpmFilePath: string,
  ndkPath: string,
  useCache: boolean,
  cwd: string,
  shouldResolve = true
): Promise<void> {
  const qpm = await readQPM<QPMPackage>(qpmFilePath)
  const ndk = qpm.workspace?.ndk

  const androidNdkPath = process.env['ANDROID_NDK_LATEST_HOME']
  if (androidNdkPath) {
    const runnerNdkRoot = path.dirname(androidNdkPath)
    await githubExecAsync(qpmBinaryPath, ['config', 'ndk-path', runnerNdkRoot])

    if (shouldResolve && ndk) {
      // Without -d, QPM only checks whether an installed runner NDK satisfies the requirement.
      const result = await githubExecAsync(qpmBinaryPath, ['ndk', 'resolve'], {
        cwd,
        ignoreReturnCode: true
      })
      if (result.exitCode === 0) {
        core.info(`Using runner-provided NDK at ${runnerNdkRoot}`)
        return
      }

      core.info('Runner-provided NDK does not satisfy the package requirement; resolving into the QPM cache')
      // Avoid restoring a cache onto the runner-managed SDK directory.
      await githubExecAsync(qpmBinaryPath, ['config', 'ndk-path', ndkPath])
    }
  }

  if (!shouldResolve) return

  if (!ndk) {
    core.info(`No NDK specified in ${QPM_JSON}, skipping NDK resolution`)
    return
  }

  // cache keys cannot contain commas
  const ndkCacheKey = `qpm-ndk-${ndk.replace(/,/g, '_')}`
  let cacheHit: string | undefined = undefined

  if (useCache) {
    core.info(`Restoring NDK cache for ${ndk}`)
    cacheHit = await cache.restoreCache([ndkPath], ndkCacheKey, ['qpm-ndk-'])
  }

  core.info(`Resolving NDK for ${ndk}`)
  await githubExecAsync(qpmBinaryPath, ['ndk', 'resolve', '-d'], { cwd })

  if (useCache && !cacheHit) {
    core.info(`Saving NDK cache for ${ndk}`)
    await saveCacheIfExists([ndkPath], ndkCacheKey)
  }
}

export async function run(): Promise<void> {
  try {
    const parameters = getActionParameters()
    const { restore, token, version, resolveNdk, qpmVersion, packagePath } = parameters

    const packageDir = path.resolve(packagePath ?? '.')
    const qpmFilePath = path.join(packageDir, QPM_JSON)
    const sharedQpmFilePath = path.join(packageDir, QPM_SHARED_JSON)

    const sharedQpmFileHash = await (async () => {
      if (fs.existsSync(sharedQpmFilePath)) {
        return crypto
          .createHash('sha256')
          .update(await fsAsync.readFile(sharedQpmFilePath))
          .digest('hex')
      }
      return null
    })()

    // fail before doing any work if publishing can't succeed
    if (parameters.publish && !parameters.publishToken) {
      core.setFailed('publish_token is required to publish')
      return
    }

    const octokit = github.getOctokit(token)

    // download QPM
    const qpmBinaryPath = await downloadQpm(octokit, token, qpmVersion)
    if (!qpmBinaryPath) {
      core.setFailed('Unable to download QPM, failing')
      return
    }
    core.setOutput('qpm_path', qpmBinaryPath)

    let cachePathOutput = (await githubExecAsync(qpmBinaryPath, QPM_COMMAND_CACHE_PATH)).stdout

    cachePathOutput = stripAnsi(cachePathOutput)

    // Config path is: (fancycolor)E:\SSDUse\AppData\QPM_Temp
    const cachePath = cachePathOutput.split('Config path is: ')[1].trim()

    const paths = [cachePath]
    const key = `qpm-cache-${sharedQpmFileHash ?? ''}`
    if (parameters.cache) {
      core.info(`Restoring cache at ${paths.join(', ')}`)
      const restoreKeys = ['qpm-cache-']
      await cache.restoreCache(paths, key, restoreKeys, undefined, true)
    }

    // Resolve the NDK and download it if necessary
    await resolveNDK(qpmBinaryPath, qpmFilePath, path.join(cachePath, 'ndk'), parameters.cache, packageDir, resolveNdk)

    // Update version, from the input or the git tag
    const qpm = await readQPM<QPMPackage>(qpmFilePath)
    if (version && version !== qpm.version) {
      qpm.version = version
      await writeQPM(qpmFilePath, qpm)
    }
    core.info(`Using version ${qpm.version} (from ${parameters.versionSource})`)
    core.setOutput('version', qpm.version)

    // qpm2.json must be final before the qpkg is built, so publish metadata is written now
    if (parameters.publish) {
      await preparePublish(parameters)
    }

    if (restore) {
      await githubExecAsync(qpmBinaryPath, [QPM_COMMAND_RESTORE], {
        cwd: packageDir
      })
    }

    if (parameters.cache) {
      await saveCacheIfExists(paths, key)
    }

    // late publish runs in the post step instead, where outputs can't be set
    if (parameters.publish === PublishMode.now) {
      const { qpkgUrl, qmodUrl } = await publishRun(parameters)
      if (qpkgUrl) core.setOutput('qpkg_url', qpkgUrl)
      if (qmodUrl) core.setOutput('qmod_url', qmodUrl)
    }
  } catch (error) {
    if (error instanceof Error) core.setFailed(error.message)
  }
}
