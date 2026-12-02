#!/usr/bin/env node
/**
 * Install, verify or remove the dsh-access-connector bundle in a DSH profile.
 *
 * The plugin is a plain DSH bundle: installing it means `dsh plugin add <spec>`,
 * which appends the package to the profile's `dsh.profile.bundles` list. This
 * script only removes the friction around that command:
 *
 *   - finds a `dsh` CLI even when it is not on PATH (Desktop ships one),
 *   - finds pnpm inside the DSH runtime when pnpm is not installed globally,
 *   - verifies the result by reading the profile manifest instead of trusting logs.
 *
 * Usage:
 *   node install.mjs [--profile web] [--source <url|path|name>] [--home <dir>]
 *                    [--dsh <cmd>] [--check | --uninstall] [--dry-run]
 *
 * Exit codes: 0 success, 1 failure, 2 bad usage.
 */

import { spawnSync } from 'node:child_process'
import {
  chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync,
} from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { delimiter, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const PKG_PATH = resolve(HERE, '..', 'package.json')
const PKG = existsSync(PKG_PATH) ? JSON.parse(readFileSync(PKG_PATH, 'utf8')) : undefined
const NAME = PKG?.name ?? 'dsh-access-connector'
/** Standalone mirror that hosts this package at its root; override for a fork. */
const DEFAULT_REPO = process.env.DSH_ACCESS_CONNECTOR_REPO
  ?? 'github:zhangxuran11/dsh-access-connector'
/** Subdirectory holding the package; empty for the standalone mirror. */
const REPO_PATH = process.env.DSH_ACCESS_CONNECTOR_PATH ?? ''

/** Build the pnpm git spec, e.g. `github:owner/repo#<ref>&path:/connector`. */
function gitSpec(ref) {
  const params = [ref, REPO_PATH ? `path:${REPO_PATH}` : ''].filter(Boolean).join('&')
  return params ? `${DEFAULT_REPO}#${params}` : DEFAULT_REPO
}

function usage(exitCode = 0) {
  const text = `Install ${NAME} into a DSH profile.

  node install.mjs [options]

Options:
  --profile <name>   DSH profile to install into (default: web)
  --source <spec>    any pnpm spec: git URL, tarball URL, local path or package name
                     (default: ${gitSpec()})
  --ref <ref>        git branch, tag or commit to install from (default: default branch)
  --home <dir>       DSH home (default: $DSH_HOME, else ~/.dsh)
  --dsh <cmd>        dsh executable to use (default: dsh on PATH, else the Desktop app)
  --check            only verify that the profile already has the bundle
  --uninstall        remove the bundle from the profile
  --purge            with --uninstall: also delete this plugin's hub config file
  --dry-run          print the command instead of running it
  -h, --help         show this help
`
  process.stdout.write(text)
  process.exit(exitCode)
}

function fail(message, code = 1) {
  process.stderr.write(`error: ${message}\n`)
  process.exit(code)
}

function parseArgs(argv) {
  const opts = { profile: 'web', check: false, uninstall: false, dryRun: false }
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    const eq = arg.indexOf('=')
    const key = eq === -1 ? arg : arg.slice(0, eq)
    const inline = eq === -1 ? undefined : arg.slice(eq + 1)
    const value = () => {
      if (inline !== undefined) return inline
      const next = argv[++i]
      if (next === undefined) fail(`${key} needs a value`, 2)
      return next
    }
    switch (key) {
      case '--profile': opts.profile = value(); break
      case '--source': opts.source = value(); break
      case '--ref': opts.ref = value(); break
      case '--home': opts.home = value(); break
      case '--dsh': opts.dsh = value(); break
      case '--check': opts.check = true; break
      case '--uninstall': opts.uninstall = true; break
      case '--purge': opts.purge = true; break
      case '--dry-run': opts.dryRun = true; break
      case '-h': case '--help': usage(0); break
      default: fail(`unknown argument: ${arg}`, 2)
    }
  }
  return opts
}

function isWindows() {
  return process.platform === 'win32'
}

/** Resolve an executable name against PATH, honouring PATHEXT on Windows. */
function which(name) {
  const exts = isWindows()
    ? (process.env.PATHEXT ?? '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean)
    : ['']
  for (const dir of (process.env.PATH ?? '').split(delimiter)) {
    if (!dir) continue
    for (const ext of exts) {
      const candidate = join(dir, name + ext)
      if (existsSync(candidate)) return candidate
    }
  }
  return undefined
}

/** A command description spawnSync can run: `shell` is needed for .cmd shims. */
function commandFor(cmd, args = [], env = {}) {
  const lower = cmd.toLowerCase()
  const shell = isWindows() && (lower.endsWith('.cmd') || lower.endsWith('.bat'))
  return { cmd, args, shell, env }
}

function findDsh(explicit) {
  if (explicit) return commandFor(explicit)
  const onPath = which('dsh')
  if (onPath) return commandFor(onPath)
  if (isWindows()) {
    const exe = join(process.env.LOCALAPPDATA ?? '', 'Programs', 'DeepSeek Harness', 'DeepSeek Harness.exe')
    if (existsSync(exe)) {
      // The Desktop ships the CLI as a package inside app.asar; Electron-as-node runs it.
      const bin = join(
        dirname(exe), 'resources', 'app.asar', 'dsh', 'node_modules',
        '@deepseek-ai', 'dsh', 'lib', 'bin.js',
      )
      return commandFor(exe, [bin], { ELECTRON_RUN_AS_NODE: '1' })
    }
  }
  fail(
    'no dsh CLI found. Install it (npm i -g @deepseek-ai/dsh) or pass --dsh <path>.\n' +
    'In the Desktop app the CLI lives inside app.asar; set --dsh to the app executable ' +
    'and it will be used in Electron-as-node mode.',
  )
}

/** Locate the pnpm shipped inside a DSH runtime, if the profile home has one. */
function findBundledPnpm(home) {
  const roots = [join(home, 'dsh-runtimes'), join(homedir(), '.dsh', 'dsh-runtimes')]
  for (const root of roots) {
    if (!existsSync(root)) continue
    for (const runtime of readdirSync(root)) {
      const cjs = join(root, runtime, 'dependencies', 'pnpm', 'bin', 'pnpm.cjs')
      if (existsSync(cjs)) return cjs
    }
  }
  return undefined
}

/**
 * Return a directory to prepend to PATH so `pnpm` resolves, creating a tiny
 * shim when only the DSH runtime's pnpm.cjs exists. Returns undefined when
 * pnpm is already on PATH or cannot be found.
 */
function ensurePnpm(home) {
  if (which('pnpm')) return undefined
  const cjs = findBundledPnpm(home)
  if (!cjs) {
    fail(
      'pnpm is not on PATH and no DSH runtime pnpm was found.\n' +
      'Install pnpm (npm i -g pnpm) or keep the DSH runtime that ships it.',
    )
  }
  const dir = join(tmpdir(), 'dsh-access-pnpm')
  mkdirSync(dir, { recursive: true })
  if (isWindows()) {
    const shim = join(dir, 'pnpm.cmd')
    writeFileSync(shim, `@echo off\r\nnode "${cjs}" %*\r\n`)
  } else {
    const shim = join(dir, 'pnpm')
    writeFileSync(shim, `#!/bin/sh\nexec node "${cjs}" "$@"\n`)
    chmodSync(shim, 0o755)
  }
  process.stderr.write(`note: pnpm not on PATH, using the DSH runtime copy via ${dir}\n`)
  return dir
}

function profileDir(home, profile) {
  return join(home, 'profiles', profile)
}

function readManifest(home, profile) {
  const file = join(profileDir(home, profile), 'package.json')
  if (!existsSync(file)) return undefined
  try {
    return JSON.parse(readFileSync(file, 'utf8'))
  } catch {
    return undefined
  }
}

/** Version actually present in the profile (not the one this script ships with). */
function installedVersion(home, profile) {
  const file = join(profileDir(home, profile), 'node_modules', NAME, 'package.json')
  if (!existsSync(file)) return undefined
  try {
    return JSON.parse(readFileSync(file, 'utf8')).version
  } catch {
    return undefined
  }
}

function verify(home, profile) {
  const manifest = readManifest(home, profile)
  if (!manifest) {
    process.stderr.write(`not installed: profile ${profile} has no manifest at ${profileDir(home, profile)}\n`)
    return false
  }
  const dependency = manifest.dependencies?.[NAME]
  const bundle = manifest.dsh?.profile?.bundles?.includes(NAME) ?? false
  if (dependency && bundle) {
    process.stdout.write(
      `installed: ${NAME}@${installedVersion(home, profile) ?? '?'} in profile "${profile}" (spec: ${dependency})\n`,
    )
    return true
  }
  const missing = [!dependency && 'dependency', !bundle && 'dsh.profile.bundles entry'].filter(Boolean)
  process.stderr.write(`not installed in profile "${profile}": missing ${missing.join(' and ')}\n`)
  return false
}

function runDsh(dsh, args, env) {
  const result = spawnSync(dsh.cmd, [...dsh.args, ...args], {
    stdio: 'inherit',
    env: { ...process.env, ...dsh.env, ...env },
    shell: dsh.shell,
  })
  if (result.error) fail(result.error.message)
  return result.status ?? 1
}

/** Files the plugin writes outside the package: profile-scoped and home-scoped hub config. */
function pluginStatePaths(home, profile) {
  return [
    join(profileDir(home, profile), 'dsh-access.hub.json'),
    join(home, 'dsh-access.hub.json'),
  ]
}

/**
 * Delete the plugin's own persisted state. The hub token normally lives in the
 * credentials store instead, which this script does not edit; report it so the
 * user can clear it from Settings.
 */
function purgePluginState(home, profile) {
  for (const file of pluginStatePaths(home, profile)) {
    if (!existsSync(file)) continue
    rmSync(file, { force: true })
    process.stdout.write(`removed ${file}\n`)
  }
  const credentials = join(home, '.credentials.yaml')
  if (existsSync(credentials) && readFileSync(credentials, 'utf8').includes('DSH_ACCESS_AGENT_TOKEN')) {
    process.stdout.write(
      `note: ${credentials} still holds DSH_ACCESS_AGENT_TOKEN; remove it from Settings -> Credentials\n` +
      '      (or before uninstalling, use the plugin\'s "disconnect and forget" action, which clears both).\n',
    )
  }
}

function main() {
  const opts = parseArgs(process.argv.slice(2))
  const home = resolve(opts.home ?? process.env.DSH_HOME ?? join(homedir(), '.dsh'))
  const profile = opts.profile
  const dsh = findDsh(opts.dsh)
  const pnpmDir = (opts.check || opts.dryRun) ? undefined : ensurePnpm(home)
  const env = { DSH_HOME: home }
  if (pnpmDir) env.PATH = pnpmDir + delimiter + (process.env.PATH ?? '')

  if (opts.check) process.exit(verify(home, profile) ? 0 : 1)
  if (opts.uninstall) {
    const args = ['plugin', '--profile', profile, 'remove', NAME]
    if (opts.dryRun) {
      process.stdout.write(`would run: ${dsh.cmd} ${[...dsh.args, ...args].join(' ')}\n`)
      return
    }
    const status = runDsh(dsh, args, env)
    if (status !== 0) fail(`dsh plugin remove failed with exit code ${status}`)
    if (readManifest(home, profile)?.dependencies?.[NAME]) {
      fail('the package is still listed in the profile manifest after remove')
    }
    process.stdout.write(`removed ${NAME} from profile "${profile}". Restart dsh web to unload it.\n`)
    if (opts.purge) purgePluginState(home, profile)
    else if (pluginStatePaths(home, profile).some(existsSync)) {
      process.stdout.write('the plugin left its hub config behind; re-run with --purge to delete it\n')
    }
    return
  }

  const source = opts.source ?? gitSpec(opts.ref)
  const args = ['plugin', '--profile', profile, 'add', source]
  if (opts.dryRun) {
    process.stdout.write(`would run: ${dsh.cmd} ${[...dsh.args, ...args].join(' ')}\n`)
    return
  }
  if (isWindows() && source.includes('&')) {
    process.stderr.write('caution: Windows shells split arguments at "&"; if this fails, drop --ref or use --source with a tarball\n')
  }
  const status = runDsh(dsh, args, env)
  if (status !== 0) {
    if (/^(git\+|github:)/.test(source)) {
      process.stderr.write(
        'hint: git specs are resolved with git on this host, even for public repositories.\n' +
        '      check with:  git ls-remote <repo>\n' +
        '      a private repository also needs credentials (deploy key or token).\n' +
        `      offline alternative:  node install.mjs --profile ${profile} --source <tarball-url>\n`,
      )
    }
    fail(`dsh plugin add failed with exit code ${status}`)
  }
  if (!verify(home, profile)) fail('install command succeeded but the profile manifest does not list the bundle')
  process.stdout.write(`\nrestart the target to load it:  dsh --profile ${profile}\n`)
  process.stdout.write('the connector listens only after you enable it in Settings -> dsh-access.\n')
}

main()
