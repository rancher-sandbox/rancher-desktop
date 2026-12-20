/**
 * Helpers for determining the application version when signing/packaging.
 *
 * The version should be supplied by the caller (via `--version` or the
 * `RD_VERSION` environment variable) so that the signing scripts do not need
 * to read it from `package.json`, whose version may not match the artifact
 * being signed.  Callers may still provide a fallback (for example, the
 * version recorded in the archive's `electron-builder.yml`) for backwards
 * compatibility with existing invocations that pass no version.
 */

/**
 * Extract the value of a `--version <version>` or `--version=<version>`
 * argument, if present.
 */
export function parseVersionArg(argv: string[]): string | undefined {
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];

    if (arg === '--version') {
      const version = argv[i + 1];

      if (!version || version.startsWith('--')) {
        throw new Error('--version requires a version argument, e.g. --version 1.2.3');
      }
      return version;
    }
    if (arg.startsWith('--version=')) {
      const version = arg.slice('--version='.length);

      if (!version) {
        throw new Error('--version requires a version argument, e.g. --version=1.2.3');
      }
      return version;
    }
  }

  return undefined;
}

/**
 * Resolve the application version from, in order of precedence: an explicit
 * argument, the `RD_VERSION` environment variable, and a caller-provided
 * fallback.  A leading `v` (as in a git tag) is stripped.  Returns
 * `undefined` if no source provides a version.
 */
export function resolveVersion(
  explicitVersion?: string,
  env: NodeJS.ProcessEnv = process.env,
  fallbackVersion?: string,
): string | undefined {
  const version = explicitVersion?.trim() || env.RD_VERSION?.trim() || fallbackVersion?.trim();

  return version ? version.replace(/^v/, '') : undefined;
}

/**
 * Convert an application version to the four-component form used for the
 * Windows installer (WiX) version and the signed artifact name.  A
 * git-describe style version such as `1.2.3-45-gabcdef` becomes `1.2.3.45`;
 * a plain `1.2.3` is returned unchanged.
 */
export function normalizeInstallerVersion(version: string): string {
  const [, semver, offset] = /^v?(\d+\.\d+\.\d+)(?:-(\d+))?/.exec(version.trim()) ?? [];

  if (!semver) {
    throw new Error(`Could not parse version string ${ version }`);
  }

  return offset ? `${ semver }.${ offset }` : semver;
}
