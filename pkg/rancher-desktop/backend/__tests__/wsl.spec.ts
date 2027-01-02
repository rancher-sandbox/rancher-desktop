/** @jest-environment node */

import { spawnSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';

import yaml from 'yaml';

import mockModules from '@pkg/utils/testUtils/mockModules';

/** Read an asset from the source tree. */
function readAsset(name: string) {
  return fs.readFileSync(path.join('pkg', 'rancher-desktop', 'assets', name), 'utf-8');
}

// The jest configuration maps every asset to one stub module, so this mock
// serves both assets used here: wsl.ts reads `WSLDistro.version` from
// dependencies.yaml at load time, and buildkitdConf() interpolates
// buildkit.confd into a string.
mockModules({
  '@pkg/assets/dependencies.yaml': {
    ...yaml.parse(readAsset('dependencies.yaml')),
    toString: () => readAsset(path.join('scripts', 'buildkit.confd')),
  },
  electron:             undefined,
  '@pkg/utils/logging': undefined,
  '@pkg/utils/paths':   {},
  'native-reg':         {},
});

const { buildkitdConf } = await import('@pkg/backend/wsl');

const describeWithShell = spawnSync('sh', ['-c', 'true']).status === 0 ? describe : describe.skip;

describeWithShell('buildkitdConf', () => {
  let workdir: string;

  beforeEach(async() => {
    workdir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'rd-buildkitd-conf-'));
  });
  afterEach(async() => {
    await fs.promises.rm(workdir, { recursive: true, force: true });
  });

  it.each([
    '/mnt/c/Users/user/AppData/Local/rancher-desktop/logs',
    '/mnt/c/Users/Jane Doe/AppData/Local/rancher-desktop/logs',
    `/mnt/c/Users/Jane.O'Brien/AppData/Local/rancher-desktop/logs`,
  ])('sets log_file when sourced by the shell: %s', async(logDir) => {
    const confPath = path.join(workdir, 'buildkitd');

    await fs.promises.writeFile(confPath, buildkitdConf(logDir));

    const result = spawnSync('sh', ['-c', '. "$1" && printf %s "$log_file"', 'sh', confPath], { encoding: 'utf-8' });

    expect(result.stderr).toEqual('');
    expect(result.status).toEqual(0);
    expect(result.stdout).toEqual(`${ logDir }/buildkitd.log`);
  });
});
