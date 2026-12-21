import cds from '@sap/cds'
import { realpathSync, statSync } from 'node:fs'
import Module from 'node:module'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

export const SERVER_ROOT = path.resolve(fileURLToPath(new URL('..', import.meta.url)))

// cds.root defaults to the cwd, i.e. the user's project. Pin it to this package so that lazily loaded
// configuration and service implementations (e.g. cds.connect.to for search_docs) don't come from the project.
// Import this module before anything else that uses cds; the library API (api.js) doesn't, to leave hosts alone.
cds.root = SERVER_ROOT

const isWithin = (root, file) => {
  const relative = path.relative(root, file)
  return relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative)
}

const realRoot = (root) => {
  try {
    return realpathSync(root)
  } catch {
    return path.resolve(root)
  }
}

/**
 * Lets cds compile a project's model without running code from it, until the returned function is called:
 * - `cds.env` skips executable configuration (`.cdsrc.js` of the project and its plugins) inside `untrustedRoots`;
 *   data sources (package.json#cds, .cdsrc.json/.yaml, .cdsrc-private.json, env files, CDS_* variables) still apply.
 *   Env files only set `process.env` of the calling thread; a `CDS_CONFIG` pointing to a .js file is caught below.
 * - CommonJS loads of non-JSON modules from `untrustedRoots` fail, except for the server's own dependencies.
 *   This catches the remaining `require()` calls of `cds.env` on project paths such as `<root>/.cdsrc.json`,
 *   which Node resolves to `.cdsrc.json.js`, `.cdsrc.json.node` or `.cdsrc.json/index.js` if no such file exists.
 * @returns {{ restore: () => void, skipped: string[] }} `skipped` lists the existing files `cds.env` didn't load
 */
export function forbidProjectCode(untrustedRoots) {
  const Config = Object.getPrototypeOf(cds.env)
  // Resolved module filenames are real paths, so compare against real paths too.
  const roots = untrustedRoots.map(realRoot)
  const isUntrusted = (file) => roots.some((root) => isWithin(root, realRoot(file)))

  const originalConfigLoad = Object.getOwnPropertyDescriptor(Config, 'load')
  const skipped = []
  Config.load = function (dir, file, options) {
    const configFile = path.join(dir, file)
    // Judged by its folder, so a symlink in the project can't point the file outside the workspace.
    if (/\.[cm]?js$/.test(file) && isUntrusted(dir)) {
      if (statSync(configFile, { throwIfNoEntry: false })?.isFile()) skipped.push(configFile)
      return
    }
    return originalConfigLoad.value.call(this, dir, file, options)
  }

  const trustedRoot = path.dirname(path.dirname(cds.home)) // the node_modules folder holding the server's @sap/cds
  const originalModuleLoad = Module._load
  Module._load = function (request, parent, isMain) {
    let filename
    try {
      filename = Module._resolveFilename(request, parent, isMain)
    } catch {
      return originalModuleLoad.apply(this, arguments)
    }
    if (
      path.isAbsolute(filename) &&
      path.extname(filename) !== '.json' &&
      isUntrusted(filename) &&
      !isWithin(trustedRoot, filename)
    ) {
      throw new Error(`Refusing to load code from the project: ${filename}`)
    }
    return originalModuleLoad.apply(this, arguments)
  }

  const restore = () => {
    Object.defineProperty(Config, 'load', originalConfigLoad)
    Module._load = originalModuleLoad
  }
  return { restore, skipped }
}
