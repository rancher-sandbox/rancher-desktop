import fs from 'fs';
import * as path from 'path';

import { defineConfig } from '@playwright/test';

const ci = !!process.env.CI;
const outputDir = path.join(import.meta.dirname, '..', 'e2e', 'test-results');
const testDir = path.join(import.meta.dirname, '..', '..', 'e2e');
// The provisioned github runners are much slower overall than cirrus's, so allow 2 hours for a full e2e run
const timeScale = ci ? 4 : 1;
const suffix = '.e2e.spec.ts';

// The CI workflow e2e-all.yaml runs each project in its own job.  It has its own list of the projects,
// so add a new project there too.
const specs: Record<string, string[]> = {
  app: [
    'diagnostics',
    'first-run-window',
    'lockedFields',
    'main',
    'native-dialogs',
    'preferences',
    'preferences-settings',
    'quit-on-close',
    'reset-and-snapshot-dialogs',
    'start-in-background',
    'startup-profiles',
    'status-help-and-snapshot-names',
    'wsl-integrations',
  ],
  containers: ['containers', 'port-forwarding-and-containers', 'volumes'],
  kubernetes: ['backend', 'kubernetes-version-and-image-pull'],
  dashboard:  ['cluster-dashboard', 'dashboard'],
  extensions: ['extensions', 'image-scan-and-extensions', 'images-and-snapshots', 'sudo-prompt-and-engine-switch'],
  rdctl:      ['credentials-server', 'rdctl', 'tray-menu'],
};

// Playwright silently skips a spec that doesn't belong to any project.
const assigned = Object.values(specs).flat().map(name => name + suffix);
const unassigned = fs.readdirSync(testDir).filter(file => file.endsWith(suffix) && !assigned.includes(file));

if (unassigned.length > 0) {
  throw new Error(`Add these specs to a project in ${ import.meta.filename }: ${ unassigned.join(', ') }`);
}

const config = defineConfig({
  testDir,
  outputDir,
  forbidOnly:    ci,
  timeout:       10 * 60 * 1000 * timeScale,
  globalTimeout: 30 * 60 * 1000 * timeScale,
  workers:       1,
  reporter:      ci ? [['github'], ['list']] : 'list',
  retries:       ci ? 2 : 0,
  projects:      Object.entries(specs).map(([name, files]) => ({
    name,
    testMatch: files.map(file => `**/${ file }${ suffix }`),
  })),
  use: {
    trace: {
      mode:        'on-all-retries',
      screenshots: true,
    },
  },
});

export default config;
