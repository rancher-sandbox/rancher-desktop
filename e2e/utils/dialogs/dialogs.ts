/**
 * Reads and closes the native error box from Electron's dialog.showErrorBox().
 * The box blocks the main process, so Playwright can't talk to the app while the
 * box is open.
 */
import path from 'path';
import util from 'util';

import { execFile } from '@pkg/utils/childProcess';

const script = (name: string) => path.join(import.meta.dirname, name);

async function run(file: string, ...args: string[]): Promise<string> {
  // Don't use spawnFile() here, because it returns normally after a timeout.  The
  // error from execFile() includes stderr.
  const { stdout } = await util.promisify(execFile)(file, args, { timeout: 60_000, windowsHide: true });

  return stdout;
}

function runDialogScript(command: 'read' | 'press', pid: number): Promise<string> {
  if (process.platform === 'darwin') {
    return run('/usr/bin/osascript', script('macos.applescript'), command, `${ pid }`);
  }

  return run('powershell.exe', '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', script('windows.ps1'), command, `${ pid }`);
}

/** Get the X11 window of the box.  xdotool fails if it doesn't find a window. */
async function findLinuxWindow(pid: number): Promise<string> {
  // Without --all, xdotool returns the windows that match either the PID or the name.
  const windows = await run('xdotool', 'search', '--all', '--onlyvisible', '--pid', `${ pid }`, '--name', '^Error$');

  return windows.trim().split('\n')[0];
}

/**
 * Get the text in the error box of the process.  This fails if the box isn't open.
 * On Linux it returns an empty string, because X11 knows only the window's title.
 */
export async function readErrorBox(pid: number): Promise<string> {
  if (process.platform === 'linux') {
    await findLinuxWindow(pid);

    return '';
  }

  return await runDialogScript('read', pid);
}

/** Press the OK button of the error box. */
export async function closeErrorBox(pid: number) {
  if (process.platform === 'linux') {
    // Xvfb runs without a window manager, so windowactivate doesn't work.  Don't give
    // "key" a window, because it would then send events that programs can ignore.
    await run('xdotool', 'windowfocus', '--sync', await findLinuxWindow(pid), 'key', 'Return');
  } else {
    await runDialogScript('press', pid);
  }
}
