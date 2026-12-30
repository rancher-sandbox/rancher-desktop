/**
 * Helpers for downloading files.
 */

import { spawnSync } from 'child_process';
import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import stream from 'stream';
import util from 'util';

import unzipper from 'unzipper';

import { simpleSpawn } from '@/scripts/simple_process';

type ChecksumAlgorithm = 'sha1' | 'sha256' | 'sha512';

/**
 * A sha256 checksum as stored in `dependencies.yaml`, where the prefix names
 * the algorithm for readers of the file.  Values always carry lowercase hex,
 * so any two compare with `===`.
 */
export type Sha256Checksum = `sha256:${ string }`;

/** Parses a raw value as a {@link Sha256Checksum}, or throws. */
export function parseSha256Checksum(value: unknown): Sha256Checksum {
  if (typeof value !== 'string' || !/^sha256:[0-9a-f]{64}$/i.test(value)) {
    throw new Error(`Invalid sha256 checksum ${ JSON.stringify(value) }; expected "sha256:<64 hex chars>"`);
  }

  return value.toLowerCase() as Sha256Checksum;
}

async function sha256File(filePath: string): Promise<Sha256Checksum> {
  return `sha256:${ await hashFile(filePath, 'sha256') }`;
}

export interface DownloadOptions {
  /** The checksum the downloaded bytes must match. */
  expectedChecksum?: Sha256Checksum;
  /** Whether to re-download files that already exist. */
  overwrite?:        boolean;
  /** The file mode required. */
  access?:           number;
  /** The file needs a new ad-hoc signature. */
  codesign?:         boolean;
}

export type ArchiveDownloadOptions = DownloadOptions & {
  // The name in the archive of the file; defaults to base name of the destination.
  entryName?: string;
};

/** Network error codes that we retry: DNS hiccups, dropped connections, and failed HTTP/2 streams. */
const RETRYABLE_CODES = new Set([
  'EAI_AGAIN',               // DNS lookup timed out
  'ECONNRESET',              // connection reset by peer mid-transfer
  'ECONNREFUSED',            // connection refused
  'ETIMEDOUT',               // connection timed out
  'EPIPE',                   // broken pipe
  'UND_ERR_CONNECT_TIMEOUT', // undici connect timeout
  'UND_ERR_SOCKET',          // undici socket closed early
  'ERR_HTTP2_STREAM_ERROR',  // HTTP/2 stream closed with an error
]);

/**
 * Returns the retryable network error code carried by `ex`, if any.  `fetch`
 * wraps the underlying socket error as `TypeError: fetch failed` with the real
 * error in `cause`, so we walk the `cause` chain to any depth.
 */
function retryableNetworkError(ex: any): string | undefined {
  for (const prop of ['code', 'errno']) {
    if (typeof ex?.[prop] === 'string' && RETRYABLE_CODES.has(ex[prop])) {
      return ex[prop];
    }
  }
  if (ex?.cause) {
    return retryableNetworkError(ex.cause);
  }
}

/**
 * Fetches `url`, retrying transient network failures (a DNS hiccup, a dropped
 * connection such as ECONNRESET, or a refused HTTP/2 stream) with exponential
 * backoff.  The default schedule (1s, 2s, 4s, 8s, 16s, then 30s) spans
 * ~2 minutes before giving up.  A CI re-run covers a longer outage.
 * Non-transient errors propagate immediately.
 */
export async function fetchWithRetry(
  url: string,
  { retries = 8, baseDelayMs = 1_000, maxDelayMs = 30_000 } = {},
): Promise<Response> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await fetch(url, { redirect: 'follow' });
    } catch (ex: any) {
      const code = retryableNetworkError(ex);

      if (!code || attempt >= retries) {
        throw ex;
      }
      const delayMs = Math.min(baseDelayMs * 2 ** attempt, maxDelayMs);

      console.log(`Recoverable error (${ code }) downloading ${ url }, retrying in ${ Math.round(delayMs / 1_000) }s (${ attempt + 1 }/${ retries })...`);
      await util.promisify(setTimeout)(delayMs);
    }
  }
}

function checkDownloadStatusOrThrow(url: string, response: Response): void {
  if (!response.ok) {
    const requestId = response.headers.get('x-github-request-id');
    const requestAnnotation = requestId ? ` [request: ${ requestId }]` : '';
    throw new Error(`Error downloading ${ url } (${ response.status }) ${ response.statusText }${ requestAnnotation }`);
  }
}

/**
 * Download the given URL, making the result executable.
 * @param url The URL to download
 * @param destPath The path to download to
 * @param options Additional options for the download.
 */
export async function download(url: string, destPath: string, options: DownloadOptions = {}): Promise<void> {
  const expectedChecksum = options.expectedChecksum;
  const overwrite = options.overwrite ?? false;
  const access = options.access ?? fs.constants.X_OK;

  // Codesign rewrites destPath in place, so its bytes no longer match
  // the upstream digest.  Keep the verified bytes at .unsigned and
  // hash that on cache-hit checks.
  const hashTarget = options.codesign ? `${ destPath }.unsigned` : destPath;

  if (!overwrite) {
    try {
      await fs.promises.access(destPath, access);
      if (expectedChecksum) {
        try {
          const actualChecksum = await sha256File(hashTarget);

          if (actualChecksum === expectedChecksum) {
            console.log(`${ destPath } already exists with expected checksum, not re-downloading.`);

            return;
          }
          console.log(`${ destPath } exists but the checksum of ${ hashTarget } differs ([${ actualChecksum }] vs expected [${ expectedChecksum }]); re-downloading.`);
        } catch (ex: any) {
          if (ex.code !== 'ENOENT') {
            throw ex;
          }
          console.log(`${ destPath } exists but ${ hashTarget } is missing; re-downloading.`);
        }
      } else {
        console.log(`${ destPath } already exists, not re-downloading.`);

        return;
      }
    } catch (ex: any) {
      if (ex.code !== 'ENOENT') {
        throw ex;
      }
    }
  }
  console.log(`Downloading ${ url } to ${ destPath }...`);
  await fs.promises.mkdir(path.dirname(destPath), { recursive: true });
  const response = await fetchWithRetry(url);

  checkDownloadStatusOrThrow(url, response);
  if (!response.body) {
    throw new Error(`Error downloading ${ url }: did not receive response body`);
  }
  const tempPath = `${ destPath }.download`;

  try {
    const file = fs.createWriteStream(tempPath);

    await response.body.pipeTo(stream.Writable.toWeb(file));

    if (expectedChecksum) {
      const actualChecksum = await sha256File(tempPath);

      if (actualChecksum !== expectedChecksum) {
        throw new Error(`Expecting URL ${ url } to have checksum [${ expectedChecksum }], got [${ actualChecksum }]`);
      }
    }
    const mode =
            (access & fs.constants.X_OK) ? 0o755 : (access & fs.constants.W_OK) ? 0o644 : 0o444;

    await fs.promises.chmod(tempPath, mode);
    if (options.codesign) {
      const unsignedPath = `${ destPath }.unsigned`;

      await fs.promises.rename(tempPath, unsignedPath);
      await fs.promises.copyFile(unsignedPath, destPath);
      await fs.promises.chmod(destPath, mode);
      const result = spawnSync(
        'codesign',
        ['--force', '--sign', '-', destPath],
        { stdio: 'inherit' },
      );

      if (result.status !== 0) {
        // Drop the unsigned cache so the next run re-downloads and re-signs;
        // otherwise the cache-hit path would hash the unsigned file and skip
        // the failed signing step forever.
        await fs.promises.rm(unsignedPath, { force: true });
        const detail = result.error ? `: ${ result.error.message }` : '';

        throw new Error(`codesign failed for ${ destPath } (exit ${ result.status })${ detail }`);
      }
    } else {
      await fs.promises.rename(tempPath, destPath);
    }
  } finally {
    try {
      await fs.promises.unlink(tempPath);
    } catch (ex: any) {
      if (ex.code !== 'ENOENT') {
        console.error(ex);
      }
    }
  }
}

/**
 * Streams the file at `filePath` through the named hash and returns the
 * hex-encoded digest.  Read errors propagate to the caller.
 */
export async function hashFile(filePath: string, algorithm: ChecksumAlgorithm = 'sha256'): Promise<string> {
  const hash = crypto.createHash(algorithm);

  await new Promise<void>((resolve, reject) => {
    const stream = fs.createReadStream(filePath);

    stream.on('error', reject);
    hash.on('finish', () => resolve());
    stream.pipe(hash);
  });

  return hash.digest('hex');
}

/**
 * Return the contents of a given URL.
 * @param url The URL to download
 * @returns The file contents.
 */
export async function getResource(url: string): Promise<string> {
  const response = await fetchWithRetry(url);

  checkDownloadStatusOrThrow(url, response);

  return await response.text();
}

/**
 * Download a tar.gz file to a temp dir, expand,
 * and move the expected binary to the final dir
 *
 * @param url The URL to download.
 * @param destPath The path to download to, including the executable name.
 * @param options Additional options for the download.
 * @returns The full path of the final binary.
 */
export async function downloadTarGZ(url: string, destPath: string, options: ArchiveDownloadOptions = {}): Promise<string> {
  const access = options.access ?? fs.constants.X_OK;
  const tgzPath = `${ destPath.replace(/\.exe$/, '') }.tar.gz`;
  const fileToExtract = options.entryName || path.basename(destPath);
  const mode =
        (access & fs.constants.X_OK) ? 0o755 : (access & fs.constants.W_OK) ? 0o644 : 0o444;

  await fs.promises.mkdir(path.dirname(destPath), { recursive: true });

  // Persist the verified archive next to destPath; download() handles
  // the cache-hit checksum check against the manifest.  Strip codesign
  // because that runs against the extracted binary, not the archive.
  const { codesign: _codesign, ...inner } = options;

  await download(url, tgzPath, { ...inner, access: fs.constants.W_OK });

  // Re-extract on every postinstall so destPath always reflects the
  // current archive, even after a version bump that re-downloaded
  // tgzPath above.  copyFile overwrites destPath unconditionally,
  // so a postinstall run while Rancher Desktop or another shell
  // holds the binary fails with EBUSY/EPERM on Windows or ETXTBSY
  // on Linux.
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), `rd-${ path.basename(destPath, '.exe') }-`));
  const args = ['tar', '-zxf', tgzPath, '--directory', workDir, fileToExtract];

  try {
    if (os.platform().startsWith('win')) {
      // On Windows, force use the bundled bsdtar.
      // We may find GNU tar on the path, which looks at the Windows-style path
      // and considers C:\Temp to be a reference to a remote host named `C`.
      const systemRoot = process.env.SystemRoot;

      if (!systemRoot) {
        throw new Error('Could not find system root');
      }
      args[0] = path.join(systemRoot, 'system32', 'tar.exe');
    }
    await simpleSpawn(args[0], args.slice(1));
    await fs.promises.copyFile(path.join(workDir, fileToExtract), destPath);
    await fs.promises.chmod(destPath, mode);
  } finally {
    fs.rmSync(workDir, { recursive: true, maxRetries: 10 });
  }

  return destPath;
}

/**
 * Throw if a directory between destDir and destPath is a symlink, because
 * writing to destPath would follow it, and it can point outside destDir.
 */
async function assertNoSymlinkInPath(destDir: string, destPath: string): Promise<void> {
  let dir = destDir;

  for (const part of path.relative(destDir, path.dirname(destPath)).split(path.sep).filter(Boolean)) {
    dir = path.join(dir, part);

    const stats = await fs.promises.lstat(dir).catch(() => undefined);

    if (stats?.isSymbolicLink()) {
      throw new Error(`Refusing to extract ${ destPath }: ${ dir } is a symlink`);
    }
  }
}

/**
 * Extract a zip archive into destDir, keeping symlinks and Unix file modes.
 * The unzipper package's Extract helper drops both, and the macOS Electron
 * bundle needs them. Replaces any file or symlink already at an entry's path.
 */
export async function extractZip(archive: string, destDir: string): Promise<void> {
  // Windows hosts can't rely on an `unzip` command, since Git for Windows
  // doesn't ship one.

  const directory = await unzipper.Open.file(archive);

  for (const entry of directory.files) {
    const destPath = path.join(destDir, entry.path);
    const relative = path.relative(destDir, destPath);

    // Skip entries outside the destination directory.
    if (relative === '' || relative.startsWith('..') || path.isAbsolute(relative)) {
      continue;
    }

    await assertNoSymlinkInPath(destDir, destPath);

    if (entry.type === 'Directory') {
      await fs.promises.mkdir(destPath, { recursive: true });
      continue;
    }

    await fs.promises.mkdir(path.dirname(destPath), { recursive: true });
    await fs.promises.rm(destPath, { force: true });

    const unixMode = entry.externalFileAttributes >>> 16;
    const isSymlink = (unixMode & fs.constants.S_IFMT) === fs.constants.S_IFLNK;

    if (isSymlink) {
      const target = (await entry.buffer()).toString('utf-8');

      await fs.promises.symlink(target, destPath);
      continue;
    }

    await stream.promises.pipeline(
      entry.stream(),
      fs.createWriteStream(destPath, { mode: (unixMode & 0o777) || 0o644 }),
    );
  }
}

/**
 * Download a zip file to a temp dir, expand,
 * and move the expected binary to the final dir
 *
 * @param url The URL to download.
 * @param destPath The path to download to, including the executable name.
 * @param options Additional options for the download.
 * @returns The full path of the final binary.
 */
export async function downloadZip(url: string, destPath: string, options: ArchiveDownloadOptions = {}): Promise<string> {
  const access = options.access ?? fs.constants.X_OK;
  const zipPath = `${ destPath.replace(/\.exe$/, '') }.zip`;
  const fileToExtract = options.entryName || path.basename(destPath);
  const mode =
        (access & fs.constants.X_OK) ? 0o755 : (access & fs.constants.W_OK) ? 0o644 : 0o444;

  await fs.promises.mkdir(path.dirname(destPath), { recursive: true });

  // Persist the verified archive next to destPath; download() handles
  // the cache-hit checksum check against the manifest.  Strip codesign
  // because that runs against the extracted binary, not the archive.
  const { codesign: _codesign, ...inner } = options;

  await download(url, zipPath, { ...inner, access: fs.constants.W_OK });

  // Re-extract on every postinstall so destPath always reflects the
  // current archive, even after a version bump that re-downloaded
  // zipPath above.  copyFileSync overwrites destPath unconditionally,
  // so a postinstall run while Rancher Desktop or another shell
  // holds the binary fails with EBUSY/EPERM on Windows or ETXTBSY
  // on Linux.
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), `rd-${ path.basename(destPath, '.exe') }-`));

  try {
    await extractZip(zipPath, workDir);
    fs.copyFileSync(path.join(workDir, fileToExtract), destPath);
    fs.chmodSync(destPath, mode);
  } finally {
    fs.rmSync(workDir, { recursive: true, maxRetries: 10 });
  }

  return destPath;
}
