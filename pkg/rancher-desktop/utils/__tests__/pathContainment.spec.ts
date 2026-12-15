import path from 'path';

import { isPathInside } from '@pkg/utils/pathContainment';

describe('isPathInside', () => {
  describe.each([
    ['posix', path.posix, '/a/dir', '/elsewhere/x'],
    ['win32', path.win32, 'C:\\a\\dir', 'C:\\elsewhere\\x'],
  ])('%s', (_name, pathImpl, dir, absoluteElsewhere) => {
    it.each([
      '../x',
      '..',
      'a/../../x',
    ])('should reject relative path "%s"', (target) => {
      expect(isPathInside(dir, pathImpl.join(dir, target), pathImpl)).toBe(false);
    });

    it('should reject an absolute path elsewhere', () => {
      expect(isPathInside(dir, absoluteElsewhere, pathImpl)).toBe(false);
    });

    it.each([
      'a/b',
      '..foo',
      '',
    ])('should accept relative path "%s"', (target) => {
      expect(isPathInside(dir, pathImpl.join(dir, target), pathImpl)).toBe(true);
    });
  });

  it.each([
    'D:\\x',
    '\\\\server\\share\\x',
  ])('should reject win32 path %s on another root', (target) => {
    expect(isPathInside('C:\\a\\dir', target, path.win32)).toBe(false);
  });
});
