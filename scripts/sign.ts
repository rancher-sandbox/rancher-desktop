/**
 * This script signs existing builds.
 *
 * Usage: yarn sign [--version <version>] -- blahblah.zip
 *
 * On Windows, --version (or the RD_VERSION environment variable) supplies
 * the version used to name the signed installer, so it does not need to be
 * read from package.json; when omitted, the version recorded in the
 * archive's electron-builder.yml is used instead.
 */

import crypto from 'crypto';
import fs from 'fs';
import path from 'path';

import { parseVersionArg } from './lib/app-version';
import * as macos from './lib/sign-macos';
import * as windows from './lib/sign-win32';

import { extractZip } from '@/scripts/lib/download';

async function signArchive(archive: string, version?: string): Promise<void> {
  const distDir = path.join(process.cwd(), 'dist');

  await fs.promises.mkdir(distDir, { recursive: true });
  const workDir = await fs.promises.mkdtemp(path.join(distDir, 'sign-'));
  const archiveDir = path.join(workDir, 'unpacked');
  let artifacts: string[] | undefined;

  try {
    // Extract the archive
    console.log(`Extracting ${ archive } to ${ archiveDir }...`);
    await fs.promises.mkdir(archiveDir, { recursive: true });
    await extractZip(archive, archiveDir);

    // Detect the archive type
    for (const file of await fs.promises.readdir(archiveDir)) {
      if (file.endsWith('.exe')) {
        artifacts = await windows.sign(workDir, version);
        break;
      }
      if (file.endsWith('.app')) {
        artifacts = await macos.sign(workDir);
        break;
      }
    }

    if (!artifacts) {
      throw new Error(`Could not find any files to sign in ${ archive }`);
    }
    await Promise.all(artifacts.map(f => computeChecksum(f)));

    for (const line of ['Signed results:', ...artifacts.map(f => ` - ${ f }`)]) {
      console.log(line);
    }
  } finally {
    await fs.promises.rm(workDir, { recursive: true, maxRetries: 3 });
  }
}

async function computeChecksum(artifact: string) {
  const hash = crypto.createHash('sha512');
  const reader = fs.createReadStream(artifact);

  await new Promise((resolve, reject) => {
    hash.on('finish', resolve);
    hash.on('error', reject);
    reader.pipe(hash);
  });
  await fs.promises.writeFile(
    `${ artifact }.sha512sum`,
    `${ hash.digest('hex') } *${ path.basename(artifact) }`);
}

await (async() => {
  const args = process.argv.slice(2);
  const version = parseVersionArg(args);
  const archives: string[] = [];

  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--version') {
      i++; // Skip the version value; parseVersionArg already validated it.
    } else if (args[i].endsWith('.zip')) {
      archives.push(args[i]);
    }
  }
  if (archives.length < 1) {
    throw new Error('No files provided to sign!');
  }
  for (const archive of archives) {
    await signArchive(archive, version);
  }
})();
