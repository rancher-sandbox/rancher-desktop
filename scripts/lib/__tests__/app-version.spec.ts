import { normalizeInstallerVersion, parseVersionArg, resolveVersion } from '../app-version';

describe('app-version', () => {
  describe('parseVersionArg', () => {
    it('parses --version <version>', () => {
      expect(parseVersionArg(['--version', '1.2.3', 'archive.zip'])).toBe('1.2.3');
    });

    it('parses --version=<version>', () => {
      expect(parseVersionArg(['archive.zip', '--version=1.2.3'])).toBe('1.2.3');
    });

    it('returns undefined when no version is given', () => {
      expect(parseVersionArg(['archive.zip'])).toBeUndefined();
    });

    it('throws when --version has no value', () => {
      expect(() => parseVersionArg(['--version'])).toThrow('--version requires a version argument');
      expect(() => parseVersionArg(['--version='])).toThrow('--version requires a version argument');
      expect(() => parseVersionArg(['--version', '--skip-notarize'])).toThrow('--version requires a version argument');
    });
  });

  describe('resolveVersion', () => {
    it('prefers the explicit version over the environment and fallback', () => {
      expect(resolveVersion('1.2.3', { RD_VERSION: '4.5.6' }, '7.8.9')).toBe('1.2.3');
    });

    it('uses RD_VERSION when no explicit version is given', () => {
      expect(resolveVersion(undefined, { RD_VERSION: '4.5.6' }, '7.8.9')).toBe('4.5.6');
    });

    it('uses the fallback when neither argument nor environment is given', () => {
      expect(resolveVersion(undefined, {}, '7.8.9')).toBe('7.8.9');
    });

    it('returns undefined when no source provides a version', () => {
      expect(resolveVersion(undefined, {})).toBeUndefined();
      expect(resolveVersion('', { RD_VERSION: ' ' }, '')).toBeUndefined();
    });

    it('strips a leading v from git-tag style versions', () => {
      expect(resolveVersion('v1.2.3', {})).toBe('1.2.3');
    });
  });

  describe('normalizeInstallerVersion', () => {
    it.each([
      ['1.2.3', '1.2.3'],
      ['v1.2.3', '1.2.3'],
      // git-describe style versions gain the commit offset as a fourth component.
      ['1.2.3-45-gabcdef', '1.2.3.45'],
      ['1.2.3-tech-preview', '1.2.3'],
    ])('normalizes %s to %s', (version, expected) => {
      expect(normalizeInstallerVersion(version)).toBe(expected);
    });

    it('throws for unparseable versions', () => {
      expect(() => normalizeInstallerVersion('not-a-version')).toThrow('Could not parse version string');
    });
  });
});
