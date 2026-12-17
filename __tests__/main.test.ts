import { jest, describe, it, expect, beforeEach, afterEach } from '@jest/globals'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import { mockCore, mockExec } from './helpers/mocks.js'

mockCore()
const exec = mockExec()
const defaultGetExecOutput = exec.getExecOutput.getMockImplementation()
const cache = {
  restoreCache: jest.fn<(paths: string[], key: string, restoreKeys?: string[]) => Promise<string | undefined>>(
    async () => undefined
  ),
  saveCache: jest.fn<(paths: string[], key: string) => Promise<number>>(async () => 1)
}
jest.unstable_mockModule('@actions/cache', () => cache)

const { resolveNDK } = await import('../src/main.js')

let dir: string

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qpm-ndk-'))
  exec.calls.length = 0
  delete process.env['ANDROID_NDK_LATEST_HOME']
})

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true })
  if (defaultGetExecOutput) exec.getExecOutput.mockImplementation(defaultGetExecOutput)
  if (originalAndroidNdkPath === undefined) {
    delete process.env['ANDROID_NDK_LATEST_HOME']
  } else {
    process.env['ANDROID_NDK_LATEST_HOME'] = originalAndroidNdkPath
  }
})

const originalAndroidNdkPath = process.env['ANDROID_NDK_LATEST_HOME']

function writePackage(workspace: Record<string, unknown>): string {
  const file = path.join(dir, 'qpm2.json')
  fs.writeFileSync(file, JSON.stringify({ id: 'x', version: '1.0.0', workspace }))
  return file
}

describe('resolveNDK', () => {
  it('skips packages without an NDK requirement', async () => {
    await resolveNDK('qpm2', writePackage({}), '/ndk', true, dir)

    expect(exec.calls).toEqual([])
    expect(cache.restoreCache).not.toHaveBeenCalled()
  })

  it('downloads the NDK in the package directory and caches it', async () => {
    await resolveNDK('qpm2', writePackage({ ndk: '^27.2.0' }), dir, true, dir)

    expect(exec.calls).toEqual([{ command: 'qpm2', args: ['ndk', 'resolve', '-d'], cwd: dir }])
    expect(cache.restoreCache).toHaveBeenCalledWith([dir], 'qpm-ndk-^27.2.0', ['qpm-ndk-'])
    expect(cache.saveCache).toHaveBeenCalledWith([dir], 'qpm-ndk-^27.2.0')
  })

  it('resolves the NDK without caching when caching is disabled', async () => {
    await resolveNDK('qpm2', writePackage({ ndk: '^29.0.0' }), '/ndk', false, dir)

    expect(exec.calls).toEqual([{ command: 'qpm2', args: ['ndk', 'resolve', '-d'], cwd: dir }])
    expect(cache.restoreCache).not.toHaveBeenCalled()
    expect(cache.saveCache).not.toHaveBeenCalled()
  })

  it('does not save the cache on a hit', async () => {
    cache.restoreCache.mockResolvedValueOnce('qpm-ndk-^27.2.0')
    await resolveNDK('qpm2', writePackage({ ndk: '^27.2.0' }), '/ndk', true, dir)

    expect(cache.saveCache).not.toHaveBeenCalled()
  })

  it('makes NDK ranges valid cache keys', async () => {
    await resolveNDK('qpm2', writePackage({ ndk: '>=27, <28' }), dir, true, dir)

    expect(cache.saveCache).toHaveBeenCalledWith([dir], 'qpm-ndk->=27_ <28')
  })

  it('does not save the cache when the folder does not exist', async () => {
    await resolveNDK('qpm2', writePackage({ ndk: '^27.2.0' }), path.join(dir, 'missing'), true, dir)

    expect(cache.saveCache).not.toHaveBeenCalled()
  })

  it('uses the runner NDK without caching when QPM resolves it successfully', async () => {
    process.env['ANDROID_NDK_LATEST_HOME'] = '/android-sdk/ndk/29.0.14206865'

    await resolveNDK('qpm2', writePackage({ ndk: '^29.0.0' }), '/qpm-cache/ndk', true, dir)

    expect(exec.calls).toEqual([
      { command: 'qpm2', args: ['config', 'ndk-path', '/android-sdk/ndk'] },
      { command: 'qpm2', args: ['ndk', 'resolve'], cwd: dir }
    ])
    expect(cache.restoreCache).not.toHaveBeenCalled()
    expect(cache.saveCache).not.toHaveBeenCalled()
  })

  it('configures the runner NDK without resolving when resolution is disabled', async () => {
    process.env['ANDROID_NDK_LATEST_HOME'] = '/android-sdk/ndk/29.0.14206865'

    await resolveNDK('qpm2', writePackage({ ndk: '^29.0.0' }), '/qpm-cache/ndk', true, dir, false)

    expect(exec.calls).toEqual([{ command: 'qpm2', args: ['config', 'ndk-path', '/android-sdk/ndk'] }])
    expect(cache.restoreCache).not.toHaveBeenCalled()
    expect(cache.saveCache).not.toHaveBeenCalled()
  })

  it('uses the QPM cache when the runner NDK does not satisfy the requirement', async () => {
    process.env['ANDROID_NDK_LATEST_HOME'] = '/android-sdk/ndk/27.0.0'
    // `qpm ndk resolve -d` downloads into this folder, so it exists when the cache is saved
    const qpmCacheNdk = path.join(dir, 'qpm-cache', 'ndk')
    fs.mkdirSync(qpmCacheNdk, { recursive: true })
    exec.getExecOutput.mockImplementation(async (command, args, options) => {
      const result = await defaultGetExecOutput!(command, args, options)
      if (command === 'qpm2' && args?.[0] === 'ndk' && args[1] === 'resolve' && args.length === 2) {
        return { ...result, exitCode: 1 }
      }
      return result
    })

    await resolveNDK('qpm2', writePackage({ ndk: '^29.0.0' }), qpmCacheNdk, true, dir)

    expect(exec.calls).toEqual([
      { command: 'qpm2', args: ['config', 'ndk-path', '/android-sdk/ndk'] },
      { command: 'qpm2', args: ['ndk', 'resolve'], cwd: dir },
      { command: 'qpm2', args: ['config', 'ndk-path', qpmCacheNdk] },
      { command: 'qpm2', args: ['ndk', 'resolve', '-d'], cwd: dir }
    ])
    expect(cache.restoreCache).toHaveBeenCalledWith([qpmCacheNdk], 'qpm-ndk-^29.0.0', ['qpm-ndk-'])
    expect(cache.saveCache).toHaveBeenCalledWith([qpmCacheNdk], 'qpm-ndk-^29.0.0')
  })
})
