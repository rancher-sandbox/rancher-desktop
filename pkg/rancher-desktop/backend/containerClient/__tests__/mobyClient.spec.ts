/** @jest-environment node */

import fs from 'fs';
import os from 'os';
import path from 'path';
import stream from 'stream';

import tar from 'tar-stream';

import type { VMExecutor } from '@pkg/backend/backend';
import mockModules from '@pkg/utils/testUtils/mockModules';

mockModules({ electron: undefined });

const { MobyClient } = await import('@pkg/backend/containerClient/mobyClient');

describe('MobyClient', () => {
  describe('extractArchive', () => {
    let tmpDir: string;

    beforeEach(async() => {
      tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'rd-moby-extract-'));
    });
    afterEach(async() => {
      await fs.promises.rm(tmpDir, { recursive: true, force: true });
    });

    it('should reject entries outside the destination', async() => {
      const archive = path.join(tmpDir, 'archive.tar');
      const pack = tar.pack();

      pack.entry({ name: '../x' }, 'contents');
      pack.finalize();
      await stream.promises.pipeline(pack, fs.createWriteStream(archive));

      const client = new MobyClient({} as VMExecutor, '');
      const destination = path.join(tmpDir, 'dest');

      await expect(client['extractArchive'](archive, destination)).rejects.toThrow('is not in');
      expect(fs.existsSync(path.join(tmpDir, 'x'))).toBe(false);
    });
  });
});
