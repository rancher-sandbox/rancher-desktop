/**
 * Reads and clicks the tray menu of the running app.  Playwright can't do that,
 * because the menu isn't part of a web page, so each platform has a script for it.
 */
import path from 'path';
import readline from 'readline';
import util from 'util';

import { ChildProcess, execFile, spawn } from '@pkg/utils/childProcess';

import type { ElectronApplication } from '@playwright/test';

const python = '/usr/bin/python3';
const script = (name: string) => path.join(import.meta.dirname, name);

const hostProcesses: ChildProcess[] = [];
let hostEnv: Record<string, string> = {};

/** Start a process that keeps running, and return the first line of its output. */
async function startHostProcess(command: string, args: string[]): Promise<string> {
  const child = spawn(command, args, { env: { ...process.env, ...hostEnv }, stdio: ['ignore', 'pipe', 'inherit'] });

  hostProcesses.push(child);
  for await (const line of readline.createInterface({ input: child.stdout })) {
    return line;
  }
  throw new Error(`${ command } ${ args.join(' ') } exited without writing to stdout`);
}

/**
 * Start what the app needs to have a tray icon, and return the environment
 * variables for the app.  Call this before starting the app, because it looks for
 * the watcher only when it creates its icon.  Only Linux needs this.
 */
export async function startTrayHost(): Promise<Record<string, string>> {
  if (process.platform === 'linux') {
    // Start a separate session bus, because a CI job may not have one.
    hostEnv = { DBUS_SESSION_BUS_ADDRESS: await startHostProcess('dbus-daemon', ['--session', '--nofork', '--print-address']) };
    await startHostProcess(python, [script('linux-watcher.py')]);
  }

  return hostEnv;
}

/** Stop the processes from startTrayHost(). */
export function stopTrayHost() {
  for (const child of hostProcesses.splice(0).reverse()) {
    child.kill();
  }
}

async function runTrayScript(electronApp: ElectronApplication, command: 'menu' | 'click', ...args: string[]): Promise<string> {
  // On Windows, Playwright starts the app through a shell, so its process() is not the app.
  const pid = `${ await electronApp.evaluate(() => process.pid) }`;
  const [file, ...fileArgs] = {
    darwin: ['/usr/bin/osascript', script('macos.applescript'), command, pid],
    linux:  [python, script('linux-client.py'), command],
    win32:  ['powershell.exe', '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', script('windows.ps1'), command, pid],
  }[process.platform as 'darwin' | 'linux' | 'win32'];
  // Don't use spawnFile() here.  It returns normally after a timeout, and then a
  // script that hangs would look like a missing icon.  The error from execFile()
  // includes stderr.
  const { stdout } = await util.promisify(execFile)(file, [...fileArgs, ...args], {
    env:         { ...process.env, ...hostEnv },
    // On macOS, an open menu can block the script for several seconds.
    timeout:     60_000,
    windowsHide: true,
  });

  return stdout;
}

/**
 * Get the labels in the tray menu, and whether each item is enabled.  The map is
 * empty if the app doesn't have a tray icon.
 */
export async function readTrayMenu(electronApp: ElectronApplication): Promise<Map<string, boolean>> {
  const lines = (await runTrayScript(electronApp, 'menu')).split(/\r?\n/).filter(line => line);

  return new Map(lines.map((line) => {
    const [enabled, label] = line.split('\t');

    return [label, enabled === 'true'];
  }));
}

export async function clickTrayItem(electronApp: ElectronApplication, label: string) {
  await runTrayScript(electronApp, 'click', label);
}
