/** The browser that draws the pictures, and how much memory it holds. */
import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { promisify } from 'node:util';
import { chromium } from 'playwright';
import { viewerBrowserOptions } from '../viewer-browser.mjs';

const run = promisify(execFile);

/** This process answers signals itself, so that it closes the browser before it exits. */
export const openBrowser = () => chromium.launch({ ...viewerBrowserOptions(), handleSIGINT: false, handleSIGTERM: false, handleSIGHUP: false });

/** Bytes of one process. On Linux its share of what processes have in common, so that a sum counts nothing twice. */
export async function processBytes(pids) {
  if (process.platform === 'linux') {
    const kb = await Promise.all(pids.map(async pid => {
      for (const [file, field] of [['smaps_rollup', 'Pss'], ['status', 'VmRSS']]) {
        try { return Number(new RegExp(`^${field}:\\s+(\\d+) kB`, 'm').exec(await readFile(`/proc/${pid}/${file}`, 'utf8'))?.[1] ?? 0); } catch { /* the next one, or the process is gone */ }
      }
      return 0;
    }));
    return kb.reduce((a, b) => a + b, 0) * 1024;
  }
  if (process.platform === 'win32') {
    const { stdout } = await run('powershell', ['-NoProfile', '-Command', `(Get-Process -Id ${pids.join(',')} -ErrorAction SilentlyContinue | Measure-Object WorkingSet64 -Sum).Sum`]);
    return Number(stdout);
  }
  const { stdout } = await run('ps', ['-o', 'rss=', '-p', pids.join(',')]);
  return stdout.trim().split(/\s+/).reduce((sum, kb) => sum + Number(kb), 0) * 1024;
}

/** Memory of all the browser's processes in bytes, or null when it cannot be told. */
export async function browserMemory(browser) {
  try {
    const session = await browser.newBrowserCDPSession();
    try {
      const { processInfo } = await session.send('SystemInfo.getProcessInfo');
      return await processBytes(processInfo.map(p => p.id)) || null;
    } finally {
      await session.detach();
    }
  } catch { return null; }
}
