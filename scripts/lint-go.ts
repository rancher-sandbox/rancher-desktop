/**
 * This script handles linting for go-related files.
 *
 * If any argument is `--fix`, then changes are automatically applied.
 */
import fs from 'fs';
import path from 'path';

import { glob } from 'glob';
import yaml from 'yaml';

import { readDependencyVersions } from './lib/dependencies';

import { spawnFile } from '@pkg/utils/childProcess';

type SupportedPlatform = Extract<NodeJS.Platform, 'darwin' | 'linux' | 'win32'>;

const fix = process.argv.includes('--fix');

async function listFiles(...globs: string[]): Promise<string[]> {
  const { stdout } = await spawnFile('git', ['ls-files', ...globs], { stdio: 'pipe' });

  return stdout.split(/\r?\n/).filter(x => x);
}

async function getModules(): Promise<string[]> {
  return (await listFiles('**/go.mod')).map(mod => path.dirname(mod));
}

/**
 * Modules that are not in `go.work`. We build the programs that we ship in that
 * workspace, and it uses a single version of each dependency, the highest that
 * its modules require. If a test program were in the workspace, updating its
 * dependencies could also change the programs that we ship.
 */
const standaloneModules = ['bats/tests/networking/test-vpn'];

/**
 * Modules whose version depends on a different module.  The top level key is
 * the directory containing `go.mod`, relative to the top of the source tree;
 * for example, `src/go/wsl-helper`.  The second level is the go module to
 * modify; the value is the go module in the same `go.mod` to refer to.
 *
 * No module needs a linked version, so the map is empty; we keep the
 * machinery for the next module that does.
 */
const linkedModules: Record<string, Record<string, string>> = {};

/**
 * The subset of `go mod edit -json` output that we care about.
 */
interface GoModule {
  Require: {
    Path:      string;
    Version:   string;
    Indirect?: boolean;
  }[];
};

/**
 * Tagged template function for use in error strings, highlighting all the expressions.
 */
function error(input: TemplateStringsArray, ...args: any[]): string {
  const parts = input.map((s, i) => `${ s }\x1B[1;33;40m${ args[i] ?? '' }\x1B[0m`);
  return `\x1B[0;1;31mERROR\x1B[0m ${ parts.join('') }`;
}

async function processLinkedModules(dir: string, fix: boolean): Promise<boolean> {
  let noErrors = true;
  const moduleMap = linkedModules[dir];

  if (!moduleMap) {
    // We do not have overrides for this directory.
    return true;
  }

  /** Run `go` with the given arguments, returning standard output. */
  async function go(...args: string[]): Promise<string> {
    console.log(['go', ...args].join(' '));
    const { stdout } = await spawnFile('go', args, { cwd: dir, stdio: ['ignore', 'pipe', 'inherit'] });

    return stdout;
  }

  const modules: GoModule = JSON.parse(await go('mod', 'edit', '-json'));
  const requires = Object.fromEntries(modules.Require.map(r => [r.Path, r]));

  for (const [target, source] of Object.entries(moduleMap)) {
    if (!(target in requires)) {
      console.error(error`${ dir }: failed to find linked module ${ target }`);
      noErrors = false;
    }
    if (!(source in requires)) {
      console.error(error`${ dir }: linked module ${ target } has missing source ${ source }`);
      noErrors = false;
    }
    if (!noErrors) {
      continue;
    }

    const currentVersion = requires[target].Version;
    const sourcePath = (await go('list', '-m', '-f', '{{ .GoMod }}', source)).trim();
    const sourceModules: GoModule = await JSON.parse(await go('mod', 'edit', '-json', sourcePath));
    const sourceRequires = Object.fromEntries(sourceModules.Require.map(r => [r.Path, r]));

    if (target in sourceRequires) {
      const wantedVersion = sourceRequires[target].Version;

      if (currentVersion !== wantedVersion) {
        if (fix) {
          await go('get', `${ target }@${ wantedVersion }`);
        } else {
          console.error(error`${ dir }: linked module ${ target } has version ${ currentVersion }, should be ${ wantedVersion }`);
          noErrors = false;
        }
      }
    } else {
      console.error(error`${ dir }: linked module ${ target } has source ${ source } but that does not require it`);
      noErrors = false;
    }
  }

  return noErrors;
}

async function syncModules(fix: boolean): Promise<boolean> {
  const modFiles = await listFiles('**/go.mod');
  const files = ['go.work', ...modFiles, ...await listFiles('**/go.sum')];
  const getChanges = async() => {
    const { stdout } = await spawnFile('git', ['status', '--porcelain=1', '--', ...files], { stdio: 'pipe' });

    return stdout.replace(/^\s+/, '').replace(/\s+$/, '');
  };

  if (!fix) {
    const changes = await getChanges();

    if (changes) {
      console.log('This check runs go mod tidy and compares the result against git, so uncommitted changes to the Go module files break it. Commit or stash them first.');
      console.log(changes);

      return false;
    }
  }

  const linkedModulesOk = await Promise.all(modFiles.map(f => processLinkedModules(path.dirname(f), fix)));
  if (linkedModulesOk.some(v => !v)) {
    return false;
  }

  await Promise.all((await getModules()).map(cwd => spawnFile('go', ['mod', 'tidy'], { stdio: 'inherit', cwd, env: { ...process.env, GOWORK: 'off' } })));
  if (!fix) {
    const changes = await getChanges();

    if (changes) {
      const { stdout } = await spawnFile('git', ['diff', '--', ...files], { stdio: 'pipe' });

      console.log("go mod tidy modified the Go module files. Run 'yarn lint:go:fix' locally and commit the result.");
      console.log(changes);
      console.log(stdout);

      return false;
    }
  }

  return true;
}

// Run golangci-lint with the given arguments for the given OS, and return
// whether it succeeded for all modules.
async function runGoLangCILint(platform: SupportedPlatform, ...args: string[]): Promise<boolean> {
  const depVersionsPath = path.join('pkg', 'rancher-desktop', 'assets', 'dependencies.yaml');
  const dependencyVersions = await readDependencyVersions(depVersionsPath);
  const commandLine = ['go', 'run'];

  if (process.platform !== platform) {
    // We are emulating a different platform.
    const os = ({
      darwin: 'darwin',
      linux:  'linux',
      win32:  'windows',
    } as const)[platform];

    commandLine.push('-exec', `/usr/bin/env GOOS=${ os }`);
  }
  commandLine.push(
    `github.com/golangci/golangci-lint/v2/cmd/golangci-lint@v${ dependencyVersions['golangci-lint'] }`,
    ...args);

  const workspaceModules = (await getModules()).filter(m => !standaloneModules.includes(m));
  const runs = [
    { cwd: '.', env: process.env, targets: workspaceModules.map(m => `${ m }/...`) },
    ...standaloneModules.map(cwd => ({ cwd, env: { ...process.env, GOWORK: 'off' }, targets: ['./...'] })),
  ];

  for (const { cwd, env, targets } of runs) {
    const command = [...commandLine, ...targets];
    const prefix = cwd === '.' ? '' : `cd ${ cwd } && GOWORK=off `;

    try {
      console.log(prefix + command.join(' '));
      await spawnFile(command[0], command.slice(1), { stdio: 'inherit', cwd, env });
    } catch (ex) {
      return false;
    }
  }

  return true;
}

function getGoLangCISupportedPlatforms(): SupportedPlatform[] {
  // On Windows, we can't pretend to be other platforms (due to a lack of
  // /usr/bin/env).  Also don't do that in CI, because we run all platforms
  // natively.
  if (!process.env.CI && process.platform !== 'win32') {
    return ['darwin', 'linux', 'win32'];
  }

  return [process.platform] as SupportedPlatform[];
}

function goLangCIFormat(fix: boolean): Promise<boolean> {
  const args = ['fmt', '--verbose'];

  if (!fix) {
    // When not fixing, provide `--diff`; this causes the process to exit with
    // and error when a fix is required.
    args.push('--diff');
  }

  // We don't need to run fmt for all platforms, since it seems to format files
  // whether they would be built.
  return runGoLangCILint(process.platform as SupportedPlatform, ...args);
}

async function goLangCILint(fix: boolean): Promise<boolean> {
  const args = ['run', '--timeout=10m', '--allow-serial-runners', '--verbose'];

  if (fix) {
    args.push('--fix');
  }

  for (const platform of getGoLangCISupportedPlatforms()) {
    if (!(await runGoLangCILint(platform, ...args))) {
      return false;
    }
  }

  return true;
}

interface dependabotConfig {
  version: 2,
  updates: {
    'package-ecosystem':        string;
    directory:                  string;
    directories:                string[];
    schedule:                   { interval: 'daily' };
    'open-pull-requests-limit': number;
    labels:                     string[];
    ignore?:                    { 'dependency-name': string; 'update-types'?: string[]; version?: string[] }[];
    reviewers?:                 string[];
  }[];
}

// Run lint and format in series, for better output.
async function lintAndFormat(fix: boolean): Promise<boolean> {
  return await goLangCIFormat(fix) && await goLangCILint(fix);
}

async function checkDependabot(fix: boolean): Promise<boolean> {
  const configs: dependabotConfig = yaml.parse(await fs.promises.readFile('.github/dependabot.yml', 'utf8'));
  const modules = await getModules();
  const dependabotDirs = configs.updates.filter(x => x['package-ecosystem'] === 'gomod').flatMap(x => x.directories || x.directory);
  const globInputs = dependabotDirs.map(d => `${ d.replace(/^\//, '') }/go.mod`);
  const globOutputs = await glob(globInputs);
  const dependabotModules = globOutputs.map(f => path.dirname(f.replaceAll(path.sep, '/')));
  const missing = modules.filter(x => !dependabotModules.includes(x));

  if (missing.length > 0) {
    const message = ['\x1B[0;1;31m Go modules not listed in dependabot:\x1B[0m'].concat(missing);

    console.error(message.join('\n   '));

    return false;
  }

  return true;
}

Promise.all([syncModules, lintAndFormat, checkDependabot].map(fn => fn(fix))).then((successes) => {
  if (!successes.every(x => x)) {
    process.exit(1);
  }
}).catch((err) => {
  console.error(err);
  process.exit(1);
});
