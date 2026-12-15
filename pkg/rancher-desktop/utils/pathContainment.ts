import path from 'path';

/**
 * Returns whether `target` is `dir` itself or inside it.  Both paths are
 * resolved with `pathImpl`, so callers can check guest (POSIX) paths too.
 */
export function isPathInside(dir: string, target: string, pathImpl: path.PlatformPath = path): boolean {
  const relative = pathImpl.relative(dir, target);
  const separators = pathImpl.sep === '\\' ? ['\\', '/'] : [pathImpl.sep];

  if (relative === '..' || separators.some(sep => relative.startsWith(`..${ sep }`))) {
    return false;
  }

  // On Windows, `relative()` returns a path on another drive or share as an
  // absolute path.
  return !pathImpl.isAbsolute(relative);
}
