/** @jest-environment node */

import util from 'util';

import { KubeConfig } from '@kubernetes/client-node';

import { loadFromString, withoutKubeconfigText } from '@pkg/backend/kubeconfig';

describe('withoutKubeconfigText', () => {
  // An unquoted password that starts with one of these prefixes is invalid YAML,
  // and the parser's error includes the password.
  describe.each<[string, string[], (text: string) => void]>([
    ['@kubernetes/client-node', ['*', '!'], text => new KubeConfig().loadFromString(text)],
    ['our loadFromString', ['*', '|'], text => loadFromString(new KubeConfig(), text)],
  ])('%s', (_, prefixes, load) => {
    function getError(text: string) {
      try {
        withoutKubeconfigText(() => load(text));
      } catch (ex) {
        return ex;
      }
    }

    it('reports the line of the error', () => {
      const error = getError('users:\n- user:\n    token: top-secret\n   name: jane\n');

      expect(error).toHaveProperty('message', 'Invalid YAML at line 4');
      expect(util.inspect(error)).not.toContain('top-secret');
    });

    it.each(prefixes)('hides a password that starts with %s', (prefix) => {
      const error = getError(`users:\n- user:\n    password: ${ prefix }top-secret\n`);

      expect(error).toHaveProperty('message', expect.stringContaining('Invalid YAML'));
      expect(util.inspect(error)).not.toContain('top-secret');
    });
  });

  it('does not change other errors', () => {
    const error = Object.assign(new Error('no such file'), { code: 'ENOENT' });

    expect(() => withoutKubeconfigText(() => {
      throw error;
    })).toThrow(error);
  });
});
