import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { runCommand } from '../process.mjs'
import { sha256 } from './criteria.mjs'
import { blobAt, filesAt } from './git.mjs'

/** What a side's install depends on. Setup is reused only when every part of it is the same. */
export interface SetupKey {
  setup: string[][]
  /** `node --version` where setup runs. */
  node: string
  /** The package manager setup runs and its version, such as `npm 11.6.2`. */
  packageManager: string
  platform: string
  /** Committed manifests, lockfiles and package-manager configuration, with their blob ids. */
  files: Record<string, string>
  /** Package-manager configuration outside the project, such as ~/.npmrc, with its hash. */
  userConfig: Record<string, string>
  /** The variables setup gets from the policy, with each value's hash. */
  env: Record<string, string>
}

export interface ReusePlan {
  /** The cache entry's folder name. */
  id: string
  key: SetupKey
}

type Commit = { root: string; treeish: string }
type Manager = 'npm' | 'pnpm' | 'yarn' | 'bun'

const MANAGER = /^(npm|pnpm|yarn|bun)(?:-cli)?(?:\.(?:c?js|cmd|exe))?$/i
const INSTALLS: Record<Manager, (string | undefined)[]> = {
  npm: ['ci', 'install', 'i'],
  pnpm: ['install', 'i'],
  yarn: ['install', undefined],
  bun: ['install', 'i'],
}
const LOCKFILES: Record<Manager, string[]> = {
  npm: ['package-lock.json', 'npm-shrinkwrap.json'],
  pnpm: ['pnpm-lock.yaml'],
  yarn: ['yarn.lock'],
  bun: ['bun.lock', 'bun.lockb'],
}
/** Committed files a package manager reads to decide what it installs. */
const KEY_FILES = new Set([
  'package.json',
  ...Object.values(LOCKFILES).flat(),
  'pnpm-workspace.yaml',
  '.pnpmfile.cjs',
  '.npmrc',
  '.yarnrc',
  '.yarnrc.yml',
])
/** Scripts a project's own manifest can run during an install, reading any file. */
const LIFECYCLE = [
  'preinstall',
  'install',
  'postinstall',
  'prepublish',
  'preprepare',
  'prepare',
  'postprepare',
]

const nameOf = (path: string) => path.split(/[\\/]/).pop() ?? path

/** The package manager an install command runs, and the command that prints its version. */
function installOf(command: string[]) {
  const at = command.findIndex((arg) => MANAGER.test(nameOf(arg)))
  if (at < 0) return undefined
  const manager = MANAGER.exec(nameOf(command[at]))![1].toLowerCase() as Manager
  const subcommand = command.slice(at + 1).find((arg) => !arg.startsWith('-'))
  if (!INSTALLS[manager].includes(subcommand)) return undefined
  return { manager, version: [...command.slice(0, at + 1), '--version'] }
}

/** The one package manager setup runs, or why setup is something else. */
function managerOf(
  setup: string[][],
): { manager: Manager; version: string[] } | { notReusable: string } {
  const installs = setup.map(installOf)
  const other = setup.find((_, i) => !installs[i])
  if (other)
    return {
      notReusable: `${other.join(' ')} isn't a package manager's install`,
    }
  if (new Set(installs.map((install) => install!.manager)).size > 1)
    return { notReusable: 'setup runs more than one package manager' }
  return installs[0]!
}

/** Why the install can run scripts, whose output can depend on any file, if it can. */
async function scriptsOf(
  setup: string[][],
  manager: Manager,
  commit: Commit,
  manifests: string[],
) {
  if (setup.every((command) => command.includes('--ignore-scripts')))
    return undefined
  for (const path of manifests) {
    const bytes = await blobAt(commit.root, commit.treeish, path)
    const scripts = bytes ? JSON.parse(bytes.toString('utf8')).scripts : {}
    const found = LIFECYCLE.find((name) => scripts?.[name] !== undefined)
    if (found) return `${path} runs "${found}" during an install`
  }
  if (manager !== 'npm')
    return `only npm's lockfile says which packages run install scripts`
  const lock = await blobAt(commit.root, commit.treeish, 'package-lock.json')
  if (!lock)
    return 'there is no package-lock.json to say which packages run install scripts'
  const packages = JSON.parse(lock.toString('utf8')).packages ?? {}
  const scripted = Object.entries(packages).find(
    ([, entry]) => (entry as { hasInstallScript?: boolean }).hasInstallScript,
  )
  return scripted ? `${scripted[0]} has an install script` : undefined
}

/** The last line a command printed, or nothing when it failed. */
async function printed(
  command: string[],
  cwd: string,
  env: Record<string, string>,
) {
  const result = await runCommand(command, cwd, 60000, { env })
  if (result.code !== 0) return undefined
  return result.output.trim().split(/\r?\n/).pop()?.trim() || undefined
}

/** The node and package manager versions where setup runs, or nothing if one can't be read. */
async function versionsOf(
  install: { manager: Manager; version: string[] },
  checkout: string,
  env: Record<string, string>,
) {
  const node = await printed(
    ['node', '-p', 'process.version + " " + process.execPath'],
    checkout,
    env,
  )
  const managerVersion = await printed(install.version, checkout, env)
  if (!node || !managerVersion) return undefined
  const space = node.indexOf(' ')
  return {
    node: node.slice(0, space),
    nodePath: node.slice(space + 1),
    packageManager: `${install.manager} ${managerVersion}`,
  }
}

/** Package-manager configuration outside the project that exists, with its hash. */
async function userConfigOf(nodePath: string) {
  const home = homedir()
  const candidates = [
    join(home, '.npmrc'),
    join(home, '.yarnrc'),
    join(home, '.yarnrc.yml'),
    join(home, '.config', 'pnpm', 'rc'),
    ...(process.env.LOCALAPPDATA
      ? [join(process.env.LOCALAPPDATA, 'pnpm', 'config', 'rc')]
      : []),
    // npm's global configuration: in Node's folder on Windows, next to bin elsewhere.
    join(dirname(nodePath), 'etc', 'npmrc'),
    join(dirname(dirname(nodePath)), 'etc', 'npmrc'),
  ]
  const config: Record<string, string> = {}
  for (const path of candidates) {
    const bytes = await readFile(path).catch(() => undefined)
    if (bytes) config[path] = sha256(bytes)
  }
  return config
}

/**
 * The side's reuse key, or why its setup can't be reused. Only a package manager's install of a
 * committed lockfile, unable to run scripts, is reused: its result then depends only on the key.
 */
export async function reusePlan(
  setup: string[][],
  env: Record<string, string>,
  commit: Commit,
  checkout: string,
): Promise<ReusePlan | { notReusable: string }> {
  const install = managerOf(setup)
  if ('notReusable' in install) return install
  const { manager } = install
  const files = Object.fromEntries(
    (await filesAt(commit.root, commit.treeish)).filter(
      ([path]) => KEY_FILES.has(nameOf(path)) || path.startsWith('.yarn/'),
    ),
  )
  if (!LOCKFILES[manager].some((name) => files[name]))
    return {
      notReusable: `no ${LOCKFILES[manager].join(' or ')} is committed to pin what's installed`,
    }
  const manifests = Object.keys(files).filter(
    (path) => nameOf(path) === 'package.json',
  )
  const scripts = await scriptsOf(setup, manager, commit, manifests)
  if (scripts)
    return {
      notReusable: `the install can run scripts (${scripts}): add --ignore-scripts to reuse it`,
    }
  const versions = await versionsOf(install, checkout, env)
  if (!versions)
    return {
      notReusable: `couldn't read the versions of node and ${manager} that setup runs`,
    }
  const key: SetupKey = {
    setup,
    node: versions.node,
    packageManager: versions.packageManager,
    platform: `${process.platform}-${process.arch}`,
    files,
    userConfig: await userConfigOf(versions.nodePath),
    env: Object.fromEntries(
      Object.entries(env)
        .sort(([a], [b]) => a.localeCompare(b, 'en'))
        .map(([name, value]) => [name, sha256(value)]),
    ),
  }
  // A short name keeps deep paths inside the cache short; key.json holds the whole key.
  return { id: sha256(JSON.stringify(key)).slice(0, 16), key }
}
