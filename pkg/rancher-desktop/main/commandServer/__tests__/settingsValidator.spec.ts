/* eslint object-curly-newline: ["error", {"consistent": true}] */

import os from 'os';

import { jest } from '@jest/globals';
import _ from 'lodash';
import { SemVer } from 'semver';

import * as settings from '@pkg/config/settings';
import { MountType, Theme, VMType } from '@pkg/config/settings';
import { getDefaultMemory } from '@pkg/config/settingsImpl';
import { PathManagementStrategy } from '@pkg/integrations/pathManager';
import mockModules from '@pkg/utils/testUtils/mockModules';
import { RecursivePartial } from '@pkg/utils/typeUtils';

const modules = mockModules({
  os: {
    arch:     jest.spyOn(os, 'arch'),
    platform: jest.spyOn(os, 'platform'),
  },
  '@pkg/utils/osVersion': {
    getMacOsVersion: jest.fn<() => SemVer>(() => new SemVer('13.5.0')),
  },
});

const cfg = _.merge(
  {},
  settings.defaultSettings,
  {
    kubernetes:  { version: '1.33.4' },
    application: { pathManagementStrategy: PathManagementStrategy.Manual },
  });

const subject = new (await import('../settingsValidator')).default();

beforeEach(() => {
  modules.os.platform.mockReturnValue(process.platform);
});
afterEach(() => {
  modules.os.platform.mockRestore();
});

cfg.virtualMachine.memoryInGB ||= getDefaultMemory();
subject.k8sVersions = ['1.33.4', '1.0.0'];
describe('SettingsValidator', () => {
  it('should do nothing when given existing settings', () => {
    const [needToUpdate, errors] = subject.validateSettings(cfg, cfg);

    expect({ needToUpdate, errors }).toEqual({
      needToUpdate: false,
      errors:       [],
    });
  });

  it('should want to apply changes when valid new settings are proposed', () => {
    const newEnabled = !cfg.kubernetes.enabled;
    const newVersion = subject.k8sVersions[1];
    const newEngine = cfg.containerEngine.name === 'moby' ? 'containerd' : 'moby';
    const newFlannelEnabled = !cfg.kubernetes.options.flannel;
    const newConfig = _.merge({}, cfg, {
      containerEngine: { name: newEngine },
      kubernetes:
        {
          enabled: newEnabled,
          version: newVersion,
          options: { flannel: newFlannelEnabled },
        },
    });
    const [needToUpdate, errors] = subject.validateSettings(cfg, newConfig);

    expect({ needToUpdate, errors }).toEqual({
      needToUpdate: true,
      errors:       [],
    });
  });

  it('should reject numeric strings with trailing characters', () => {
    const [needToUpdate, errors, isFatal] = subject.validateSettings(cfg, { kubernetes: { port: '6443oops' as unknown as number } });

    expect({ needToUpdate, errors, isFatal }).toEqual({
      needToUpdate: false,
      errors:       ['Invalid value for "kubernetes.port": <"6443oops">'],
      isFatal:      false,
    });
  });

  it('should reject a fractional port', () => {
    const [needToUpdate, errors, isFatal] = subject.validateSettings(cfg, { kubernetes: { port: '6443.7' as unknown as number } });

    expect({ needToUpdate, errors, isFatal }).toEqual({
      needToUpdate: false,
      errors:       ['Invalid value for "kubernetes.port": <6443.7>'],
      isFatal:      false,
    });
  });

  it('should reject a fractional CPU count', () => {
    modules.os.platform.mockReturnValue('linux');
    const [needToUpdate, errors, isFatal] = subject.validateSettings(cfg, { virtualMachine: { numberCPUs: 2.5 } });

    expect({ needToUpdate, errors, isFatal }).toEqual({
      needToUpdate: false,
      errors:       ['Invalid value for "virtualMachine.numberCPUs": <2.5>'],
      isFatal:      false,
    });
  });

  it('should reject a fractional CPU count given as a string', () => {
    modules.os.platform.mockReturnValue('linux');
    const [needToUpdate, errors, isFatal] = subject.validateSettings(cfg, { virtualMachine: { numberCPUs: '2.5' as unknown as number } });

    expect({ needToUpdate, errors, isFatal }).toEqual({
      needToUpdate: false,
      errors:       ['Invalid value for "virtualMachine.numberCPUs": <2.5>'],
      isFatal:      false,
    });
  });

  it('should accept a fractional memory size', () => {
    modules.os.platform.mockReturnValue('linux');
    const [needToUpdate, errors] = subject.validateSettings(cfg, { virtualMachine: { memoryInGB: cfg.virtualMachine.memoryInGB + 0.5 } });

    expect({ needToUpdate, errors }).toEqual({
      needToUpdate: true,
      errors:       [],
    });
  });

  describe('all standard fields', () => {
    // Special fields that cannot be checked here; this includes enums and maps.
    const specialFields = [
      ['application', 'pathManagementStrategy'],
      ['application', 'locale'],
      ['application', 'theme'],
      ['containerEngine', 'allowedImages', 'locked'],
      ['containerEngine', 'mobyStorageDriver'],
      ['containerEngine', 'name'],
      ['experimental', 'kubernetes', 'options', 'spinkube'],
      ['experimental', 'virtualMachine', 'diskSize'], // Special parsing.
      ['experimental', 'virtualMachine', 'mount', '9p', 'cacheMode'],
      ['experimental', 'virtualMachine', 'mount', '9p', 'msizeInKib'],
      ['experimental', 'virtualMachine', 'mount', '9p', 'protocolVersion'],
      ['experimental', 'virtualMachine', 'mount', '9p', 'securityModel'],
      ['experimental', 'virtualMachine', 'proxy', 'noproxy'],
      ['kubernetes', 'version'],
      ['version'],
      ['virtualMachine', 'mount', 'type'],
      ['virtualMachine', 'type'],
      ['virtualMachine', 'useRosetta'],
      ['WSL', 'integrations'],
    ];

    // Fields that can only be set on specific platforms.
    const platformSpecificFields: Record<string, ReturnType<typeof os.platform>> = {
      'application.adminAccess':                                     'linux',
      'experimental.virtualMachine.mount.virtiofs.legacyInterrupts': 'darwin',
      'experimental.virtualMachine.proxy.enabled':                   'win32',
      'experimental.virtualMachine.proxy.address':                   'win32',
      'experimental.virtualMachine.proxy.password':                  'win32',
      'experimental.virtualMachine.proxy.port':                      'win32',
      'experimental.virtualMachine.proxy.username':                  'win32',
      'experimental.virtualMachine.sshPortForwarder':                'darwin',
      'kubernetes.ingress.localhostOnly':                            'win32',
      'virtualMachine.memoryInGB':                                   'darwin',
      'virtualMachine.numberCPUs':                                   'linux',
    };

    const spyValidateSettings = jest.spyOn(subject, 'validateSettings');

    function checkSetting(path: string[], defaultSettings: any) {
      const prefix = path.length === 0 ? '' : `${ path.join('.') }.`;
      const props = [];

      if (specialFields.some(specialField => _.isEqual(path, specialField))) {
        return;
      }

      for (const key of Object.keys(defaultSettings)) {
        if (typeof defaultSettings[key] === 'object') {
          checkSetting(path.concat(key), defaultSettings[key]);
        } else {
          if (specialFields.some(specialField => _.isEqual(path.concat(key), specialField))) {
            continue;
          }
          props.push(key);
        }
      }

      if (props.length === 0) {
        return;
      }

      describe.each(props.sort())(`${ prefix }%s`, (key) => {
        const keyPath = path.concat(key);

        if (keyPath.join('.') in platformSpecificFields) {
          beforeEach(() => {
            modules.os.platform.mockReturnValue(platformSpecificFields[keyPath.join('.')]);
          });
        }

        it('should never complain when nothing is changed', () => {
          const input = _.set({}, keyPath, _.get(cfg, keyPath));
          const [needToUpdate, errors] = subject.validateSettings(cfg, input);

          expect({ needToUpdate, errors }).toEqual({
            needToUpdate: false,
            errors:       [],
          });
        });

        if (specialFields.some(specialField => _.isEqual(path.concat(key), specialField))) {
          return;
        }

        it('should allow changing', () => {
          let newValue: any;

          switch (typeof defaultSettings[key]) {
          case 'boolean':
            newValue = !defaultSettings[key];
            break;
          case 'number':
            newValue = defaultSettings[key] + 1;
            break;
          case 'string':
            newValue = `${ defaultSettings[key] }!`;
            break;
          default:
            expect(['boolean', 'number', 'string']).toContain(typeof defaultSettings[key]);
          }

          const input = _.set({}, keyPath, newValue);
          const [needToUpdate, errors] = subject.validateSettings(cfg, input);

          expect({ needToUpdate, errors }).toEqual({
            needToUpdate: true,
            errors:       [],
          });
        });

        it('should disallow invalid values', () => {
          let invalidValue: any;

          if (typeof defaultSettings[key] !== 'string') {
            invalidValue = 'invalid value';
          } else {
            invalidValue = 3;
          }

          const input = _.set({}, keyPath, invalidValue);
          const [needToUpdate, errors, isFatal] = subject.validateSettings(cfg, input);

          expect({ needToUpdate, errors, isFatal }).toEqual({
            needToUpdate: false,
            errors:       [`Invalid value for "${ prefix }${ key }": <${ JSON.stringify(invalidValue) }>`],
            isFatal:      false,
          });
        });

        if (typeof defaultSettings[key] === 'boolean') {
          it('should accept string true', () => {
            const orig = _.merge({}, cfg, _.set({}, keyPath, false));
            const [needToUpdate, errors] = subject.validateSettings(orig, _.set({}, keyPath, 'true'));

            expect({ needToUpdate, errors }).toEqual({
              needToUpdate: true,
              errors:       [],
            });
          });
          it('should accept string false', () => {
            const orig = _.merge({}, cfg, _.set({}, keyPath, true));
            const [needToUpdate, errors] = subject.validateSettings(orig, _.set({}, keyPath, 'false'));

            expect({ needToUpdate, errors }).toEqual({
              needToUpdate: true,
              errors:       [],
            });
          });
        }
      });
    }

    checkSetting([], cfg);

    it('should have validated at least one setting', () => {
      expect(spyValidateSettings).toHaveBeenCalled();
    });
  });

  describe('containerEngine.name', () => {
    function configWithValue(value: string | settings.ContainerEngine): settings.Settings {
      return {
        ...cfg,
        containerEngine: {
          ...cfg.containerEngine,
          name: value as settings.ContainerEngine,
        },
      };
    }

    describe('should accept valid settings', () => {
      const validKeys = Object.keys(settings.ContainerEngine).filter(x => x !== 'NONE');

      test.each(validKeys)('%s', (key) => {
        const typedKey = key as keyof typeof settings.ContainerEngine;
        const [needToUpdate, errors] = subject.validateSettings(
          configWithValue(settings.ContainerEngine.NONE),
          { containerEngine: { name: settings.ContainerEngine[typedKey] } },
        );

        expect({ needToUpdate, errors }).toEqual({
          needToUpdate: true,
          errors:       [],
        });
      });
    });

    it('should reject setting to NONE', () => {
      const [needToUpdate, errors, isFatal] = subject.validateSettings(cfg, { containerEngine: { name: settings.ContainerEngine.NONE } });

      expect({ needToUpdate, errors, isFatal }).toEqual({
        needToUpdate: false,
        errors:       [expect.stringContaining('Invalid value for "containerEngine.name": <"">;')],
        isFatal:      true,
      });
    });

    describe('should accept aliases', () => {
      const aliases = ['docker'];

      it.each(aliases)('%s', (alias) => {
        const [needToUpdate, errors] = subject.validateSettings(
          configWithValue(settings.ContainerEngine.NONE),
          { containerEngine: { name: alias as settings.ContainerEngine } },
        );

        expect({ needToUpdate, errors }).toEqual({
          needToUpdate: true,
          errors:       [],
        });
      });
    });

    it('should reject invalid values', () => {
      const [needToUpdate, errors, isFatal] = subject.validateSettings(
        cfg,
        { containerEngine: { name: 'pikachu' as settings.ContainerEngine } },
      );

      expect({ needToUpdate, errors, isFatal }).toEqual({
        needToUpdate: false,
        errors:       [expect.stringContaining('Invalid value for "containerEngine.name": <"pikachu">; must be one of ["containerd","moby","docker"]')],
        isFatal:      true,
      });
    });
  });

  describe('containerEngine.mobyStorageDriver', () => {
    describe('should accept valid values', () => {
      const validValues = ['classic', 'snapshotter', 'auto'] as const;
      const pairs = validValues.flatMap(l => validValues.map(r => [l, r] as const));

      test.each(pairs)('%s -> %s', (from, to) => {
        const [needToUpdate, errors] = subject.validateSettings(
          _.merge({}, cfg, { containerEngine: { mobyStorageDriver: from } }),
          { containerEngine: { mobyStorageDriver: to } },
        );

        expect({ needToUpdate, errors }).toEqual({
          needToUpdate: from !== to,
          errors:       [],
        });
      });
    });
    it('should reject invalid values', () => {
      const [needToUpdate, errors, isFatal] = subject.validateSettings(
        cfg,
        { containerEngine: { mobyStorageDriver: 'pikachu' as any } },
      );

      expect({ needToUpdate, errors, isFatal }).toEqual({
        needToUpdate: false,
        errors:       [expect.stringContaining('Invalid value for "containerEngine.mobyStorageDriver": <"pikachu">; must be one of ["classic","snapshotter","auto"]')],
        isFatal:      true,
      });
    });
  });

  describe('WSL.integrations', () => {
    beforeEach(() => {
      modules.os.platform.mockReturnValue('win32');
    });

    it('should reject invalid values', () => {
      const [needToUpdate, errors, isFatal] = subject.validateSettings(cfg, { WSL: { integrations: 3 as unknown as Record<string, boolean> } });

      expect({ needToUpdate, errors, isFatal }).toEqual({
        needToUpdate: false,
        errors:       ['Proposed field "WSL.integrations" should be an object, got <3>.'],
        isFatal:      false,
      });
    });

    test.each([null, [true]])('should reject %p', (integrations) => {
      const [needToUpdate, errors, isFatal] = subject.validateSettings(cfg, { WSL: { integrations: integrations as unknown as Record<string, boolean> } });

      expect({ needToUpdate, errors, isFatal }).toEqual({
        needToUpdate: false,
        errors:       [expect.stringContaining('Proposed field "WSL.integrations" should be an object')],
        isFatal:      false,
      });
    });

    it('should reject being set on non-Windows', () => {
      modules.os.platform.mockReturnValue('haiku');
      const [needToUpdate, errors, isFatal] = subject.validateSettings(cfg, { WSL: { integrations: { foo: true } } });

      expect({ needToUpdate, errors, isFatal }).toEqual({
        needToUpdate: false,
        errors:       [`Changing field "WSL.integrations" via the API isn't supported.`],
        isFatal:      true,
      });
    });

    it('should reject invalid configuration', () => {
      const [needToUpdate, errors, isFatal] = subject.validateSettings(cfg, { WSL: { integrations: { distribution: 3 as unknown as boolean } } });

      expect({ needToUpdate, errors, isFatal }).toEqual({
        needToUpdate: false,
        errors:       ['Invalid value for "WSL.integrations.distribution": <3>'],
        isFatal:      false,
      });
    });

    it('should allow being changed', () => {
      const [needToUpdate, errors] = subject.validateSettings({
        ...cfg,
        WSL: { integrations: { distribution: false } },
      }, { WSL: { integrations: { distribution: true } } });

      expect({ needToUpdate, errors }).toEqual({
        needToUpdate: true,
        errors:       [],
      });
    });
  });

  describe('kubernetes.version', () => {
    it('should accept a valid version', () => {
      const [needToUpdate, errors] = subject.validateSettings(cfg, { kubernetes: { version: '1.0.0' } });

      expect({ needToUpdate, errors }).toEqual({
        needToUpdate: true,
        errors:       [],
      });
    });

    it('should reject an unknown version', () => {
      const [needToUpdate, errors, isFatal] = subject.validateSettings(cfg, {
        kubernetes: {
          version: '3.2.1',
          enabled: true,
        },
      });

      expect({ needToUpdate, errors, isFatal }).toEqual({
        needToUpdate: false,
        errors:       [`Kubernetes version "3.2.1" not found.`],
        isFatal:      false,
      });
    });

    it.each([
      { enabled: false, errors: [] },
      { enabled: true, errors: ['Kubernetes version "3.2.1" not found.'] },
    ])('should check an unchanged unknown version only when enabled: $enabled', ({ enabled, errors: expected }) => {
      const current = _.merge({}, cfg, { kubernetes: { version: '3.2.1', enabled } });
      const [needToUpdate, errors] = subject.validateSettings(current, current);

      expect({ needToUpdate, errors }).toEqual({ needToUpdate: false, errors: expected });
    });

    it('should normalize the version', () => {
      const [needToUpdate, errors] = subject.validateSettings(
        cfg,
        { kubernetes: { version: 'v1.0.0+k3s12345' } });

      expect({ needToUpdate, errors }).toEqual({
        needToUpdate: true,
        errors:       [],
      });
    });

    it('should reject a non-version value', () => {
      const [needToUpdate, errors, isFatal] = subject.validateSettings(
        cfg,
        {
          kubernetes: {
            version: 'pikachu',
            enabled: true,
          },
        });

      expect({ needToUpdate, errors, isFatal }).toEqual({
        needToUpdate: false,
        errors:       [`Kubernetes version "pikachu" not found.`],
        isFatal:      false,
      });
    });
  });

  describe('application.theme', () => {
    describe('should accept valid settings', () => {
      test.each(Object.keys(Theme))('%s', (key) => {
        const value = Theme[key as keyof typeof Theme];
        const [needToUpdate, errors] = subject.validateSettings({
          ...cfg,
          application: { ...cfg.application, theme: Theme.SYSTEM },
        }, { application: { theme: value } });

        expect({ needToUpdate, errors }).toEqual({
          needToUpdate: value !== Theme.SYSTEM,
          errors:       [],
        });
      });
    });

    it('should reject invalid values', () => {
      const [needToUpdate, errors, isFatal] = subject.validateSettings(cfg,
        { application: { theme: 'invalid' as Theme } });

      expect({ needToUpdate, errors, isFatal }).toEqual({
        needToUpdate: false,
        errors:       [`Invalid value for "application.theme": <"invalid">; must be one of ["system","light","dark"]`],
        isFatal:      true,
      });
    });
  });

  describe('application.locale', () => {
    it('should accept valid locales', () => {
      const [needToUpdate, errors] = subject.validateSettings({
        ...cfg,
        application: { ...cfg.application, locale: 'en-us' },
      }, { application: { locale: 'de' } });

      expect({ needToUpdate, errors }).toEqual({
        needToUpdate: true,
        errors:       [],
      });
    });

    it('should accept no-op changes', () => {
      const [needToUpdate, errors] = subject.validateSettings(cfg,
        { application: { locale: 'en-us' } });

      expect({ needToUpdate, errors }).toEqual({
        needToUpdate: false,
        errors:       [],
      });
    });

    it('should reject invalid values', () => {
      const [needToUpdate, errors, isFatal] = subject.validateSettings(cfg,
        { application: { locale: 'invalid' as unknown as settings.Locale } });

      expect(needToUpdate).toBe(false);
      expect(isFatal).toBe(true);
      expect(errors).toHaveLength(1);
      expect(errors[0]).toContain('Invalid value for "application.locale"');
    });
  });

  describe('pathManagementStrategy', () => {
    beforeEach(() => {
      modules.os.platform.mockReturnValue('linux');
    });
    describe('should accept valid settings', () => {
      test.each(Object.keys(PathManagementStrategy))('%s', (strategy) => {
        const value = PathManagementStrategy[strategy as keyof typeof PathManagementStrategy];
        const [needToUpdate, errors] = subject.validateSettings({
          ...cfg,
          application: {
            ...cfg.application,
            pathManagementStrategy: PathManagementStrategy.Manual,
          },
        }, { application: { pathManagementStrategy: value } });

        expect({ needToUpdate, errors }).toEqual({
          needToUpdate: value !== PathManagementStrategy.Manual,
          errors:       [],
        });
      });
    });

    it('should reject invalid values', () => {
      const [needToUpdate, errors, isFatal] = subject.validateSettings(cfg,
        { application: { pathManagementStrategy: 'invalid value' as PathManagementStrategy } });

      expect({ needToUpdate, errors, isFatal }).toEqual({
        needToUpdate: false,
        errors:       [`Invalid value for "application.pathManagementStrategy": <"invalid value">; must be one of ["manual","rcfiles"]`],
        isFatal:      true,
      });
    });
  });

  describe('allowedImage lists', () => {
    it('complains about a single duplicate', () => {
      const input: RecursivePartial<settings.Settings> = {
        containerEngine: {
          allowedImages: {
            enabled:  true,
            patterns: ['pattern1', 'pattern2', 'pattern3', 'pattern2'],
          },
        },
      };
      const [needToUpdate, errors, isFatal] = subject.validateSettings(cfg, input);

      expect({ needToUpdate, errors, isFatal }).toEqual({
        needToUpdate: false,
        errors:       ['field "containerEngine.allowedImages.patterns" has duplicate entries: "pattern2"'],
        isFatal:      false,
      });
    });
    it('complains about multiple duplicates', () => {
      const input: RecursivePartial<settings.Settings> = {
        containerEngine: {
          allowedImages: {
            enabled:  true,
            patterns: ['pattern1', 'Pattern2', 'pattern3', 'Pattern2', 'pattern1'],
          },
        },
      };
      const [needToUpdate, errors, isFatal] = subject.validateSettings(cfg, input);

      expect({ needToUpdate, errors, isFatal }).toEqual({
        needToUpdate: false,
        errors:       ['field "containerEngine.allowedImages.patterns" has duplicate entries: "pattern1", "Pattern2"'],
        isFatal:      false,
      });
    });
    it('complains about multiple duplicates that contain only whitespace lengths', () => {
      const input: RecursivePartial<settings.Settings> = {
        containerEngine: {
          allowedImages: {
            enabled:  true,
            patterns: ['pattern1', '  ', 'pattern2', '\t', 'pattern3', ''],
          },
        },
      };
      const [needToUpdate, errors, isFatal] = subject.validateSettings(cfg, input);

      expect({ needToUpdate, errors, isFatal }).toEqual({
        needToUpdate: false,
        errors:       ['field "containerEngine.allowedImages.patterns" has duplicate entries: "", "\t", "  "'],
        isFatal:      false,
      });
    });
    it('allows exactly one whitespace value', () => {
      const input: RecursivePartial<settings.Settings> = {
        containerEngine: {
          allowedImages: {
            enabled:  true,
            patterns: ['pattern1', 'pattern2', '\t', 'pattern3'],
          },
        },
      };
      const [needToUpdate, errors] = subject.validateSettings(cfg, input);

      expect({ needToUpdate, errors }).toEqual({
        needToUpdate: true,
        errors:       [],
      });
    });
  });

  describe('locked fields', () => {
    describe('containerEngine.allowedImages', () => {
      const allowedImageListConfig: settings.Settings = _.merge({}, cfg, {
        containerEngine: {
          allowedImages: {
            enabled:  false,
            patterns: ['pattern1', 'pattern2', 'pattern3'],
          },
        },
      });

      describe('when a field is locked', () => {
        describe('locking allowedImages.enabled', () => {
          const lockedSettings = { containerEngine: { allowedImages: { enabled: true } } };

          it("can't be changed", () => {
            const input: RecursivePartial<settings.Settings> = { containerEngine: { allowedImages: { enabled: true } } };
            const [needToUpdate, errors, isFatal] = subject.validateSettings(allowedImageListConfig, input, lockedSettings);

            expect({ needToUpdate, errors, isFatal }).toEqual({
              needToUpdate: false,
              errors:       ['field "containerEngine.allowedImages.enabled" is locked'],
              isFatal:      true,
            });
            expect(subject.hasLockedFieldError).toBe(true);
          });
          it('can be set to the same value', () => {
            const currentEnabled = allowedImageListConfig.containerEngine.allowedImages.enabled;
            const input: RecursivePartial<settings.Settings> = { containerEngine: { allowedImages: { enabled: currentEnabled } } };
            const [needToUpdate, errors] = subject.validateSettings(allowedImageListConfig, input, lockedSettings);

            expect({ needToUpdate, errors }).toEqual({
              needToUpdate: false,
              errors:       [],
            });
            expect(subject.hasLockedFieldError).toBe(false);
          });
        });

        describe('locking allowedImages.patterns', () => {
          const lockedSettings = { containerEngine: { allowedImages: { patterns: true } } };

          it("locked allowedImages:patterns-field can't be changed by adding a pattern", () => {
            const input: RecursivePartial<settings.Settings> = {
              containerEngine: {
                allowedImages: {
                  patterns: allowedImageListConfig.containerEngine.allowedImages.patterns.concat('pattern4'),
                },
              },
            };
            const [needToUpdate, errors, isFatal] = subject.validateSettings(allowedImageListConfig, input, lockedSettings);

            expect({ needToUpdate, errors, isFatal }).toEqual({
              needToUpdate: false,
              errors:       ['field "containerEngine.allowedImages.patterns" is locked'],
              isFatal:      true,
            });
          });

          it("locked allowedImages:patterns-field can't be changed by removing a pattern", () => {
            const input: RecursivePartial<settings.Settings> = {
              containerEngine: {
                allowedImages: {
                  patterns: allowedImageListConfig.containerEngine.allowedImages.patterns.slice(1),
                },
              },
            };
            const [needToUpdate, errors, isFatal] = subject.validateSettings(allowedImageListConfig, input, lockedSettings);

            expect({ needToUpdate, errors, isFatal }).toEqual({
              needToUpdate: false,
              errors:       ['field "containerEngine.allowedImages.patterns" is locked'],
              isFatal:      true,
            });
          });

          it('locked allowedImages:patterns-field can be set to the same value', () => {
            const input: RecursivePartial<settings.Settings> = { containerEngine: { allowedImages: { patterns: allowedImageListConfig.containerEngine.allowedImages.patterns } } };
            const [needToUpdate, errors] = subject.validateSettings(allowedImageListConfig, input, lockedSettings);

            expect({ needToUpdate, errors }).toEqual({
              needToUpdate: false,
              errors:       [],
            });
          });
        });
      });
    });

    describe('checking locks', () => {
      const ceSettings: RecursivePartial<settings.Settings> = {
        containerEngine: {
          allowedImages: {
            enabled:  false,
            patterns: ['pattern1', 'pattern2'],
          },
        },
      };
      const allowedImageListConfig: settings.Settings = _.merge({}, cfg, ceSettings);

      describe('when unlocked', () => {
        it('allows changes', () => {
          const lockedSettings = { containerEngine: { allowedImages: { patterns: false } } };
          let input: RecursivePartial<settings.Settings> = { containerEngine: { allowedImages: { enabled: true } } };
          let [needToUpdate, errors] = subject.validateSettings(allowedImageListConfig, input, lockedSettings);

          expect({ needToUpdate, errors }).toEqual({ needToUpdate: true, errors: [] });

          input = { containerEngine: { allowedImages: { patterns: ['pattern1'] } } };
          ([needToUpdate, errors] = subject.validateSettings(allowedImageListConfig, input, lockedSettings));

          expect({ needToUpdate, errors }).toEqual({
            needToUpdate: true,
            errors:       [],
          });
          input = { containerEngine: { allowedImages: { patterns: ['pattern1', 'pattern2', 'pattern3'] } } };
          ([needToUpdate, errors] = subject.validateSettings(allowedImageListConfig, input, lockedSettings));

          expect({ needToUpdate, errors }).toEqual({
            needToUpdate: true,
            errors:       [],
          });
        });
      });

      describe('when locked', () => {
        const lockedSettings = {
          containerEngine: {
            allowedImages: {
              enabled:  true,
              patterns: true,
            },
          },
        };

        it('disallows changes', () => {
          const currentEnabled = allowedImageListConfig.containerEngine.allowedImages.enabled;
          const currentPatterns = allowedImageListConfig.containerEngine.allowedImages.patterns;
          let input: RecursivePartial<settings.Settings> = { containerEngine: { allowedImages: { enabled: !currentEnabled } } };
          let [needToUpdate, errors, isFatal] = subject.validateSettings(allowedImageListConfig, input, lockedSettings);

          expect({ needToUpdate, errors, isFatal }).toEqual({
            needToUpdate: false,
            errors:       ['field "containerEngine.allowedImages.enabled" is locked'],
            isFatal:      true,
          });

          input = { containerEngine: { allowedImages: { patterns: ['picasso'].concat(currentPatterns) } } };
          ([needToUpdate, errors, isFatal] = subject.validateSettings(allowedImageListConfig, input, lockedSettings));
          expect({ needToUpdate, errors, isFatal }).toEqual({
            needToUpdate: false,
            errors:       ['field "containerEngine.allowedImages.patterns" is locked'],
            isFatal:      true,
          });

          input = { containerEngine: { allowedImages: { patterns: currentPatterns.slice(1) } } };
          ([needToUpdate, errors, isFatal] = subject.validateSettings(allowedImageListConfig, input, lockedSettings));

          expect({ needToUpdate, errors, isFatal }).toEqual({
            needToUpdate: false,
            errors:       ['field "containerEngine.allowedImages.patterns" is locked'],
            isFatal:      true,
          });
        });

        it("doesn't complain when no locked fields change", () => {
          const [needToUpdate, errors] = subject.validateSettings(allowedImageListConfig, ceSettings, lockedSettings);

          expect({ needToUpdate, errors }).toEqual({
            needToUpdate: false,
            errors:       [],
          });
        });
      });
    });
  });

  describe('application.extensions.installed', () => {
    test('should accept already-invalid input', () => {
      const changes = { application: { extensions: { installed: { '!invalid name!': '@invalid tag@' } } } };
      const input = _.merge({}, cfg, changes);
      const [changed, errors] = subject.validateSettings(input, changes);

      expect({ changed, errors }).toEqual({ changed: false, errors: [] });
    });

    const longString = new Array(255).join('x');

    test.each<[string, any, string[]]>([
      ['should reject non-dict values', 123, ['application.extensions.installed: "123" is not a valid mapping']],
      ['should reject non-string values', { a: 1 }, ['application.extensions.installed: "a" has non-string tag "1"']],
      ['should reject invalid names', { '!!@': 'latest' }, ['application.extensions.installed: "!!@" is an invalid name']],
      ['should accept names with a bare component', { image: 'tag' }, []],
      ['should accept names with a domain', { 'registry.test/name': 'tag' }, []],
      ['should accept names with multiple components', { 'registry.test/dir/name': 'tag' }, []],
      ['should reject invalid tags', { image: 'hello world' }, ['application.extensions.installed: "image" has invalid tag "hello world"']],
      ['should reject overly-long tags', { image: longString }, [`application.extensions.installed: "image" has invalid tag "${ longString }"`]],
    ])('%s', (...[, input, expectedErrors]) => {
      const [, errors] = subject.validateSettings(cfg, { application: { extensions: { installed: input } } });

      expect(errors).toEqual(expectedErrors);
    });

    it('should reject arrays', () => {
      const [, errors] = subject.validateSettings(cfg, { application: { extensions: { installed: ['tag'] as unknown as Record<string, string> } } });

      expect(errors).toEqual([expect.stringContaining('application.extensions.installed')]);
      expect(errors[0]).toContain('not a valid mapping');
    });
  });

  describe('experimental.virtual-machine.disk-size', () => {
    describe('parsing inputs', () => {
      test.each<['accept' | 'reject', string]>([
        ['accept', '100GiB'], // default value
        ['accept', '1.23GiB'], // with fractional number
        ['reject', '1.GiB'], // Trailing dot on number
        ['accept', '100 GiB'],  // with space between number and unit
        ['accept', '1.23 GiB'], // fractional number with space
        ['accept', '1234'], // no units
        ['accept', '123k'], // kilobytes, no byte suffix
        ['accept', '123mb'], // megabytes, with b suffix
        ['accept', '1234 tib'], // terabytes (spellcheck-ignore-line)
        ['reject', '1234 stuff'], // extra trailing text
      ])('should %s %s', (outcome, input) => {
        const errorMessage = `Invalid value for "experimental.virtualMachine.diskSize": <${ JSON.stringify(input) }>`;
        const expectedErrors = outcome === 'accept' ? [] : [errorMessage];
        const oldConfig = _.set(_.cloneDeep(cfg), 'experimental.virtualMachine.diskSize', 1);
        const [, errors] = subject.validateSettings(oldConfig, { experimental: { virtualMachine: { diskSize: input } } });

        expect(errors).toEqual(expectedErrors);
      });
    });
    describe('rejecting smaller values', () => {
      test.each<['accept' | 'reject', string, string]>([
        ['accept', '100GiB', '100GiB'],
        ['accept', '100GiB', '1TB'],
        ['reject', '1G', '100M'],
      ])('should %s going from %s to %s', (outcome, currentValue, desiredValue) => {
        const errorMessage = `Cannot decrease "experimental.virtualMachine.diskSize" from ${ currentValue } to ${ desiredValue }`;
        const expectedErrors = outcome === 'accept' ? [] : [errorMessage];
        const oldConfig = _.set(_.cloneDeep(cfg), 'experimental.virtualMachine.diskSize', currentValue);
        const [, errors] = subject.validateSettings(oldConfig, { experimental: { virtualMachine: { diskSize: desiredValue } } });

        expect(errors).toEqual(expectedErrors);
      });
    });
  });

  it('should complain about unchangeable fields', () => {
    const unchangeableFieldsAndValues = { version: settings.CURRENT_SETTINGS_VERSION + 1 };

    // Check that we _don't_ ask for update when we have errors.
    const input = { application: { telemetry: { enabled: !cfg.application.telemetry.enabled } } };

    for (const [path, value] of Object.entries(unchangeableFieldsAndValues)) {
      _.set(input, path, value);
    }

    const [needToUpdate, errors, isFatal] = subject.validateSettings(cfg, input);

    expect({ needToUpdate, errors, isFatal }).toEqual({
      needToUpdate: false,
      errors:       Object.keys(unchangeableFieldsAndValues).map(key => `Changing field "${ key }" via the API isn't supported.`),
      isFatal:      false,
    });
  });

  it('complains about mismatches between objects and scalars', () => {
    let [needToUpdate, errors] = subject.validateSettings(cfg, { kubernetes: 5 as unknown as Record<string, number> });

    expect(needToUpdate).toBeFalsy();
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain('Setting "kubernetes" should wrap an inner object, but got <5>');

    [needToUpdate, errors] = subject.validateSettings(cfg, {
      containerEngine: { name: { expected: 'a string' } as unknown as settings.ContainerEngine },
      kubernetes:      {
        version: { expected: 'a string' } as unknown as string,
        options: "ceci n'est pas un objet" as unknown as Record<string, boolean>,
        enabled: true,
      },
    });
    expect(needToUpdate).toBeFalsy();
    expect(errors).toHaveLength(3);
    expect(errors).toEqual([
      `Invalid value for "containerEngine.name": <{"expected":"a string"}>; must be one of ["containerd","moby","docker"]`,
      'Kubernetes version "[object Object]" not found.',
      `Setting "kubernetes.options" should wrap an inner object, but got <ceci n'est pas un objet>.`,
    ]);
  });

  it('rejects null and arrays for object settings', () => {
    for (const [field, value, expectedValue] of [
      ['kubernetes', null, 'null'],
      ['kubernetes.options', [], '[]'],
    ] as const) {
      const [needToUpdate, errors, isFatal] = subject.validateSettings(cfg, _.set({}, field, value));

      expect({ needToUpdate, errors, isFatal }).toEqual({
        needToUpdate: false,
        errors:       [`Setting "${ field }" should wrap an inner object, but got <${ expectedValue }>.`],
        isFatal:      false,
      });
    }
  });

  // Add some fields that are very unlikely to ever collide with newly introduced fields.
  it('should ignore unrecognized settings', () => {
    const [needToUpdate, errors, isFatal] = subject.validateSettings(cfg, {
      kubernetes: {
        'durian-sharkanodo': 3,
        version:             cfg.version,
        'jackfruit otto':    12,
        options:             {
          'pitaya*paprika': false,
          traefik:          cfg.kubernetes.options.traefik,
        },
        enabled: true,
      },
      portForwarding: {
        'kiwano // 8 1/2':         'cows',
        includeKubernetesServices: cfg.portForwarding.includeKubernetesServices,
      },
      'feijoa - Alps': [],
    } as unknown as settings.Settings);

    expect({ needToUpdate, errors, isFatal }).toEqual({
      needToUpdate: false,
      errors:       [expect.anything()],
      isFatal:      false,
    });
  });

  it('should allow empty Kubernetes version when Kubernetes is disabled', () => {
    const [needToUpdate, errors] = subject.validateSettings(
      cfg,
      {
        kubernetes: {
          version: '',
          enabled: false,
        },
      });

    expect(needToUpdate).toBeTruthy();
    expect(errors).toHaveLength(0);
    expect(errors).toEqual([]);
  });

  it('should disallow empty Kubernetes version when Kubernetes is enabled', () => {
    const [needToUpdate, errors] = subject.validateSettings(
      cfg,
      {
        kubernetes: {
          version: '',
          enabled: true,
        },
      });

    expect(needToUpdate).toBeFalsy();
    expect(errors).toHaveLength(1);
    expect(errors).toEqual([
      'Kubernetes version "" not found.',
    ]);
  });

  describe('virtualMachine.type', () => {
    beforeEach(() => {
      modules.os.platform.mockReturnValue('darwin');
    });

    afterEach(() => {
      modules.os.arch.mockRestore();
      modules['@pkg/utils/osVersion'].getMacOsVersion.mockRestore();
    });

    function checkForError(needToUpdate: boolean, errors: string[], errorMessage: string) {
      expect(needToUpdate).toBeFalsy();
      expect(errors).toHaveLength(1);
      expect(errors).toEqual([
        errorMessage,
      ]);
    }

    function getVMTypeSetting(vmType: VMType): RecursivePartial<settings.Settings> {
      return {
        virtualMachine: {
          type: vmType,
        },
      };
    }

    function getMountTypeSetting(mountType: MountType): RecursivePartial<settings.Settings> {
      return {
        virtualMachine: {
          mount: {
            type: mountType,
          },
        },
      };
    }

    it('should reject VZ if architecture is arm and macOS version < 13.3.0', () => {
      modules.os.arch.mockReturnValue('arm64');
      modules['@pkg/utils/osVersion'].getMacOsVersion.mockReturnValue(new SemVer('13.2.0'));
      const [needToUpdate, errors] = subject.validateSettings(
        cfg, getVMTypeSetting(VMType.VZ));

      checkForError(
        needToUpdate, errors,
        'Setting virtualMachine.type to \"vz\" on ARM requires macOS 13.3 (Ventura) or later.',
      );
    });

    it('should reject VZ if architecture is Intel macOS version < 13.0.0', () => {
      modules.os.arch.mockReturnValue('x64');
      modules['@pkg/utils/osVersion'].getMacOsVersion.mockReturnValue(new SemVer('12.0.0'));
      const [needToUpdate, errors] = subject.validateSettings(
        cfg, getVMTypeSetting(VMType.VZ));

      checkForError(
        needToUpdate, errors,
        'Setting virtualMachine.type to \"vz\" on Intel requires macOS 13.0 (Ventura) or later.',
      );
    });

    it('should reject VZ if mount type is 9p', () => {
      modules['@pkg/utils/osVersion'].getMacOsVersion.mockReturnValue(new SemVer('13.3.0'));
      const [needToUpdate, errors] = subject.validateSettings(
        _.merge({}, cfg, getMountTypeSetting(MountType.NINEP)), getVMTypeSetting(VMType.VZ));

      checkForError(
        needToUpdate, errors,
        'Setting virtualMachine.type to \"vz\" requires that ' +
        'virtual-machine.mount.type is \"reverse-sshfs\" or \"virtiofs\".',
      );
    });

    it('should reject QEMU if mount type is virtiofs on macOS', () => {
      const [needToUpdate, errors] = subject.validateSettings(
        _.merge({}, cfg, getMountTypeSetting(MountType.VIRTIOFS)), getVMTypeSetting(VMType.QEMU));

      checkForError(
        needToUpdate, errors,
        'Setting virtualMachine.type to \"qemu\" requires that ' +
        'virtual-machine.mount.type is \"reverse-sshfs\" or \"9p\".',
      );
    });
  });

  describe('noproxy', () => {
    const fqname = 'experimental.virtualMachine.proxy.noproxy';

    function noproxySetting(noproxy: string[]): RecursivePartial<settings.Settings> {
      return { experimental: { virtualMachine: { proxy: { noproxy } } } };
    }

    beforeEach(() => {
      modules.os.platform.mockReturnValue('win32');
    });

    it('should accept an empty noproxy list', () => {
      const [needToUpdate, errors] = subject.validateSettings(cfg, noproxySetting([]));

      expect({ needToUpdate, errors }).toEqual({ needToUpdate: true, errors: [] });
    });

    it('should accept valid IPv4 addresses', () => {
      const [needToUpdate, errors] = subject.validateSettings(cfg, noproxySetting(['192.168.1.1']));

      expect({ needToUpdate, errors }).toEqual({ needToUpdate: true, errors: [] });
    });

    it('should accept valid IPv4 CIDR subnets', () => {
      const [needToUpdate, errors] = subject.validateSettings(cfg, noproxySetting(['10.0.0.0/8', '172.16.0.0/12']));

      expect({ needToUpdate, errors }).toEqual({ needToUpdate: true, errors: [] });
    });

    it('should accept valid IPv6 addresses', () => {
      const [needToUpdate, errors] = subject.validateSettings(cfg, noproxySetting(['::1', 'fe80::1']));

      expect({ needToUpdate, errors }).toEqual({ needToUpdate: true, errors: [] });
    });

    it('should accept valid IPv6 CIDR subnets', () => {
      const [needToUpdate, errors] = subject.validateSettings(cfg, noproxySetting(['fd00::/8', '::1/128']));

      expect({ needToUpdate, errors }).toEqual({ needToUpdate: true, errors: [] });
    });

    it('should accept the default noproxy list unchanged without errors', () => {
      const [needToUpdate, errors] = subject.validateSettings(cfg, noproxySetting(cfg.experimental.virtualMachine.proxy.noproxy));

      expect({ needToUpdate, errors }).toEqual({ needToUpdate: false, errors: [] });
    });

    it('should accept domain names', () => {
      const [needToUpdate, errors] = subject.validateSettings(cfg, noproxySetting(['example.com']));

      expect({ needToUpdate, errors }).toEqual({ needToUpdate: true, errors: [] });
    });

    it('should accept wildcard domain entries', () => {
      const [needToUpdate, errors] = subject.validateSettings(cfg, noproxySetting(['*.example.com']));

      expect({ needToUpdate, errors }).toEqual({ needToUpdate: true, errors: [] });
    });

    it('should accept leading-dot domain entries', () => {
      const [needToUpdate, errors] = subject.validateSettings(cfg, noproxySetting(['.example.com']));

      expect({ needToUpdate, errors }).toEqual({ needToUpdate: true, errors: [] });
    });

    it('should accept domain names with subdomains', () => {
      const [needToUpdate, errors] = subject.validateSettings(cfg, noproxySetting(['sub.example.com']));

      expect({ needToUpdate, errors }).toEqual({ needToUpdate: true, errors: [] });
    });

    it('should accept mixed IP and domain entries', () => {
      const [needToUpdate, errors] = subject.validateSettings(cfg, noproxySetting(['10.0.0.0/8', 'example.com', '*.internal.corp']));

      expect({ needToUpdate, errors }).toEqual({ needToUpdate: true, errors: [] });
    });

    it('should accept single-label hostnames', () => {
      const [needToUpdate, errors] = subject.validateSettings(cfg, noproxySetting(['localhost']));

      expect({ needToUpdate, errors }).toEqual({ needToUpdate: true, errors: [] });
    });

    it('should reject bare wildcard', () => {
      const [needToUpdate, errors] = subject.validateSettings(cfg, noproxySetting(['*.']));

      expect(needToUpdate).toBe(false);
      expect(errors).toHaveLength(1);
      expect(errors[0]).toContain('invalid entries');
    });

    it('should reject domains with labels starting with hyphens', () => {
      const [needToUpdate, errors] = subject.validateSettings(cfg, noproxySetting(['-example.com']));

      expect(needToUpdate).toBe(false);
      expect(errors).toHaveLength(1);
      expect(errors[0]).toContain('invalid entries');
    });

    it('should reject duplicate entries', () => {
      const [needToUpdate, errors] = subject.validateSettings(cfg, noproxySetting(['10.0.0.1', '10.0.0.1']));

      expect(needToUpdate).toBe(false);
      expect(errors).toHaveLength(1);
      expect(errors[0]).toContain('duplicate');
    });

    it('should reject non-array values', () => {
      const [needToUpdate, errors] = subject.validateSettings(cfg, { experimental: { virtualMachine: { proxy: { noproxy: 'not-an-array' as any } } } });

      expect(needToUpdate).toBe(false);
      expect(errors).toHaveLength(1);
    });

    it('should reject CIDR with out-of-range prefix length', () => {
      const [needToUpdate, errors] = subject.validateSettings(cfg, noproxySetting(['10.0.0.0/33']));

      expect(needToUpdate).toBe(false);
      expect(errors).toHaveLength(1);
      expect(errors[0]).toContain('invalid entries');
    });

    it('should reject CIDR with non-numeric prefix', () => {
      const [needToUpdate, errors] = subject.validateSettings(cfg, noproxySetting(['10.0.0.0/abc']));

      expect(needToUpdate).toBe(false);
      expect(errors).toHaveLength(1);
      expect(errors[0]).toContain('invalid entries');
    });

    it('should report all invalid entries at once', () => {
      const [needToUpdate, errors] = subject.validateSettings(cfg, noproxySetting(['-invalid', '10.0.0.0/8', 'also-invalid-']));

      expect(needToUpdate).toBe(false);
      expect(errors).toHaveLength(1);
      expect(errors[0]).toContain('-invalid');
      expect(errors[0]).toContain('also-invalid-');
    });

    it('should reject IPv6 CIDR with out-of-range prefix length', () => {
      const [needToUpdate, errors] = subject.validateSettings(cfg, noproxySetting(['::1/129']));

      expect(needToUpdate).toBe(false);
      expect(errors).toHaveLength(1);
      expect(errors[0]).toContain('invalid entries');
    });

    it('should reject entries with whitespace', () => {
      const [needToUpdate, errors] = subject.validateSettings(cfg, noproxySetting([' 10.0.0.1', '10.0.0.2 ', 'example .com']));

      expect(needToUpdate).toBe(false);
      expect(errors).toHaveLength(1);
      expect(errors[0]).toContain('invalid entries');
    });

    it('should reject wildcard or dot-prefixed IP addresses', () => {
      const [needToUpdate, errors] = subject.validateSettings(cfg, noproxySetting(['*.10.0.0.1', '.10.0.0.1', '*.::1', '.::1']));

      expect(needToUpdate).toBe(false);
      expect(errors).toHaveLength(1);
      expect(errors[0]).toContain('invalid entries');
    });

    it('should accept a domain at the 253-character maximum length', () => {
      // 3 labels of 63 chars + 3 dots + final label = 192 + final label length
      const label63 = 'a'.repeat(63);
      const domain = `${ label63 }.${ label63 }.${ label63 }.${ 'a'.repeat(61) }`;

      expect(domain.length).toBe(253);
      const [needToUpdate, errors] = subject.validateSettings(cfg, noproxySetting([domain]));

      expect({ needToUpdate, errors }).toEqual({ needToUpdate: true, errors: [] });
    });

    it('should reject a domain exceeding 253 characters', () => {
      const label63 = 'a'.repeat(63);
      const domain = `${ label63 }.${ label63 }.${ label63 }.${ 'a'.repeat(62) }`;

      expect(domain.length).toBe(254);
      const [needToUpdate, errors] = subject.validateSettings(cfg, noproxySetting([domain]));

      expect(needToUpdate).toBe(false);
      expect(errors).toHaveLength(1);
      expect(errors[0]).toContain('invalid entries');
    });

    it('should accept a label at the 63-character maximum length', () => {
      const [needToUpdate, errors] = subject.validateSettings(cfg, noproxySetting([`${ 'a'.repeat(63) }.com`]));

      expect({ needToUpdate, errors }).toEqual({ needToUpdate: true, errors: [] });
    });

    it('should reject a label exceeding 63 characters', () => {
      const [needToUpdate, errors] = subject.validateSettings(cfg, noproxySetting([`${ 'a'.repeat(64) }.com`]));

      expect(needToUpdate).toBe(false);
      expect(errors).toHaveLength(1);
      expect(errors[0]).toContain('invalid entries');
    });

    it('should be gated to win32 platform', () => {
      modules.os.platform.mockReturnValue('darwin');
      const [needToUpdate, errors] = subject.validateSettings(cfg, noproxySetting(['10.0.0.1']));

      expect(needToUpdate).toBe(false);
      expect(errors).toHaveLength(1);
      expect(errors[0]).toContain('isn\'t supported');
    });
  });
});
