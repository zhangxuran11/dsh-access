#!/usr/bin/env node
/**
 * Release connector/ to its standalone mirror repository with git subtree.
 *
 * The monorepo stays authoritative: this script splits `connector/` out of the
 * current HEAD, tags the split commit, and pushes it to the mirror's main
 * branch plus a version tag. The mirror is generated — never edit it directly.
 *
 * Usage:
 *   node scripts/release-connector.mjs [options]
 *
 * Options:
 *   --remote <url>    mirror repository (default: git@github.com:zhangxuran11/dsh-access-connector.git)
 *   --branch <name>   mirror branch (default: main)
 *   --sha <commit>    release this existing split commit instead of running git subtree split
 *   --dry-run         run preflight and split, print the commands, change nothing
 *   --no-push         create the local tag only
 *   --skip-tests      skip `node --test connector/test`
 *   --force           allow re-tagging and force-push
 *   -h, --help        show this help
 *
 * Exit codes: 0 success, 1 failure, 2 bad usage.
 */

import { spawnSync } from 'node:child_process'
import {
  closeSync, existsSync, mkdtempSync, openSync, readFileSync, rmSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = resolve(HERE, '..')
const CONNECTOR_DIR = join(REPO_ROOT, 'connector')

const DEFAULTS = {
  remote: process.env.DSH_ACCESS_CONNECTOR_MIRROR
    ?? 'git@github.com:zhangxuran11/dsh-access-connector.git',
  branch: 'main',
}

function usage(exitCode = 0) {
  process.stdout.write(`Release connector/ to its standalone mirror with git subtree.

  node scripts/release-connector.mjs [options]

Options:
  --remote <url>    mirror repository
                    (default: ${DEFAULTS.remote})
  --branch <name>   mirror branch (default: ${DEFAULTS.branch})
  --sha <commit>    release an existing split commit instead of running git subtree split
  --dry-run         preflight and split, print the commands, change nothing
  --no-push         create the local tag only
  --skip-tests      skip the connector test run
  --force           allow re-tagging and force-push
  -h, --help        show this help
`)
  process.exit(exitCode)
}

function fail(message, code = 1) {
  process.stderr.write(`error: ${message}\n`)
  process.exit(code)
}

function parseArgs(argv) {
  const opts = { remote: DEFAULTS.remote, branch: DEFAULTS.branch, dryRun: false, noPush: false, skipTests: false, force: false }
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
      case '--remote': opts.remote = value(); break
      case '--branch': opts.branch = value(); break
      case '--sha': opts.sha = value(); break
      case '--dry-run': opts.dryRun = true; break
      case '--no-push': opts.noPush = true; break
      case '--skip-tests': opts.skipTests = true; break
      case '--force': opts.force = true; break
      case '-h': case '--help': usage(0); break
      default: fail(`unknown argument: ${arg}`, 2)
    }
  }
  return opts
}

/**
 * Run git from the repository root.
 *
 * Output is captured through temporary files rather than pipes: it keeps the
 * script usable in sandboxes that deny pipe creation, and the volume here is
 * tiny. Pass `{ stdio: 'inherit' }` for commands whose progress belongs on the
 * terminal (push).
 * @returns {{ status: number|null, stdout: string, stderr: string }}
 */
function git(args, options = {}) {
  if (options.stdio === 'inherit') {
    const result = spawnSync('git', args, { cwd: REPO_ROOT, ...options })
    if (result.error) fail(`cannot run git: ${result.error.message}`)
    return { status: result.status, stdout: '', stderr: '' }
  }
  const dir = mkdtempSync(join(tmpdir(), 'dsh-release-'))
  const outPath = join(dir, 'stdout')
  const errPath = join(dir, 'stderr')
  const outFd = openSync(outPath, 'w')
  const errFd = openSync(errPath, 'w')
  let result
  try {
    result = spawnSync('git', args, { cwd: REPO_ROOT, stdio: ['ignore', outFd, errFd] })
  } finally {
    closeSync(outFd)
    closeSync(errFd)
  }
  const stdout = readFileSync(outPath, 'utf8')
  const stderr = readFileSync(errPath, 'utf8')
  rmSync(dir, { recursive: true, force: true })
  if (result.error) fail(`cannot run git: ${result.error.message}`)
  return { status: result.status, stdout, stderr }
}

/** Run git, fail loudly on a non-zero exit, and return trimmed stdout. */
function gitOrFail(args, what) {
  const result = git(args)
  if (result.status !== 0) {
    fail(`${what} failed (git ${args.join(' ')}):\n${result.stderr.trim()}`)
  }
  return result.stdout.trim()
}

function main() {
  const opts = parseArgs(process.argv.slice(2))

  if (!existsSync(join(CONNECTOR_DIR, 'package.json'))) {
    fail(`not a connector checkout: ${CONNECTOR_DIR}/package.json is missing`)
  }
  const pkg = JSON.parse(readFileSync(join(CONNECTOR_DIR, 'package.json'), 'utf8'))
  const version = pkg.version
  if (!version) fail('connector/package.json has no version')

  const top = gitOrFail(['rev-parse', '--show-toplevel'], 'git rev-parse').replace(/\\/g, '/')
  if (top !== REPO_ROOT.replace(/\\/g, '/')) {
    fail(`run this from the dsh-access checkout (script root ${REPO_ROOT}, git root ${top})`)
  }

  const tag = `connector-v${version}`
  const mirrorTag = `v${version}`

  // A split release must describe exactly what is committed; an --sha release
  // names an existing commit, so the working tree does not matter then.
  if (!opts.sha) {
    const dirty = gitOrFail(['status', '--porcelain', '--', 'connector'], 'git status')
    if (dirty) {
      fail(`connector/ has uncommitted changes; commit them first:\n${dirty}`)
    }
  }

  if (!opts.skipTests) {
    process.stdout.write('> node --test connector/test\n')
    const tests = spawnSync(process.execPath, ['--test', 'connector/test'], { cwd: REPO_ROOT, stdio: 'inherit' })
    if (tests.status !== 0) fail('connector tests failed; nothing was tagged or pushed')
  }

  let sha = opts.sha
  if (sha) {
    if (!/^[0-9a-f]{40}$/.test(sha)) fail(`--sha must be a 40-character commit hash, got ${sha}`, 2)
  } else {
    process.stdout.write('> git subtree split -P connector\n')
    sha = gitOrFail(['subtree', 'split', '-P', 'connector'], 'git subtree split').split('\n').pop()?.trim() ?? ''
    if (!/^[0-9a-f]{40}$/.test(sha)) {
      fail(`git subtree split did not return a commit hash (got ${JSON.stringify(sha)}).\n` +
        'If git subtree is unavailable, install it or pass --sha with an existing split commit.')
    }
  }

  const head = gitOrFail(['rev-parse', 'HEAD'], 'git rev-parse HEAD')
  const existing = git(['rev-parse', '-q', '--verify', `refs/tags/${tag}`])
  if (existing.status === 0 && !opts.force) {
    fail(`tag ${tag} already exists (${existing.stdout.trim()}).\n` +
      'Bump connector/package.json version, or pass --force to re-tag.')
  }

  const pushBranch = ['push']
  const pushTag = ['push']
  if (opts.force) {
    pushBranch.push('--force')
    pushTag.push('--force')
  }
  pushBranch.push(opts.remote, `${sha}:refs/heads/${opts.branch}`)
  pushTag.push(opts.remote, `refs/tags/${tag}:refs/tags/${mirrorTag}`)

  process.stdout.write(`\nsplit commit: ${sha}\n`)
  process.stdout.write(`source:       dsh-access@${head}\n`)
  process.stdout.write(`local tag:    ${tag}\n`)
  process.stdout.write(`mirror:       ${opts.remote} (${opts.branch}, tag ${mirrorTag})\n\n`)

  if (opts.dryRun) {
    process.stdout.write('dry run, would run:\n')
    process.stdout.write(`  git tag -a ${tag} ${sha} -m "connector ${version} from dsh-access@${head}"\n`)
    process.stdout.write(`  git ${pushBranch.join(' ')}\n`)
    process.stdout.write(`  git ${pushTag.join(' ')}\n`)
    return
  }

  if (!opts.noPush) {
    const probe = git(['ls-remote', opts.remote])
    if (probe.status !== 0) {
      fail(`cannot reach the mirror ${opts.remote}:\n${probe.stderr.trim()}\n\n` +
        'Create the empty repository on GitHub first, or pass --remote with another URL.')
    }
  }

  if (existing.status === 0) gitOrFail(['tag', '-d', tag], `delete existing tag ${tag}`)
  gitOrFail(
    ['tag', '-a', tag, sha, '-m', `connector ${version} from dsh-access@${head} (subtree)`],
    `create tag ${tag}`,
  )
  process.stdout.write(`tagged ${tag}\n`)

  if (opts.noPush) {
    process.stdout.write('--no-push: skipping the mirror push\n')
    return
  }

  process.stdout.write(`> git ${pushBranch.join(' ')}\n`)
  const branchResult = git(['push', ...pushBranch.slice(1)], { stdio: 'inherit' })
  if (branchResult.status !== 0) fail('pushing the mirror branch failed')

  process.stdout.write(`> git ${pushTag.join(' ')}\n`)
  const tagResult = git(['push', ...pushTag.slice(1)], { stdio: 'inherit' })
  if (tagResult.status !== 0) fail('pushing the mirror tag failed')

  process.stdout.write(
    `\nreleased ${pkg.name}@${version}\n` +
    `install:  dsh plugin --profile web add github:zhangxuran11/dsh-access-connector\n`,
  )
}

main()
