import { accessSync, constants, realpathSync, statSync } from 'node:fs';
import { basename, delimiter, isAbsolute, join } from 'node:path';
import { check, fault, seats } from '../contracts.mjs';
import { capture, temporary } from '../process.mjs';
import * as codex from './codex.mjs';
import * as hermes from './hermes.mjs';
import * as agy from './agy.mjs';

const drivers = { codex, hermes, agy };
const windows = process.platform === 'win32';
function executable(seat, launcher) {
  const direct = isAbsolute(launcher);
  const name = seat + (windows ? '.exe' : '');
  const dirs = (process.env.PATH || '').split(delimiter).map(p => p.replace(/^"|"$/g, '')).filter(isAbsolute);
  const candidates = direct ? [launcher] : dirs.map(d => join(d, name));
  const hits = new Set();
  for (const path of candidates) {
    try {
      if (!statSync(path).isFile()) continue;
      accessSync(path, constants.X_OK);
      hits.add(realpathSync.native(path));
    } catch { /* Not an installed executable. */ }
  }
  check(hits.size <= 1, 'AMBIGUOUS_CLI');
  if (!hits.size && windows) {
    const wrapper = dirs.some(d => ['.cmd', '.ps1', '.bat'].some(ext =>
      statSync(join(d, seat + ext), { throwIfNoEntry: false })?.isFile()));
    check(!wrapper, 'WRAPPER_ONLY');
  }
  const [exe] = hits;
  check(exe, 'CLI_NOT_FOUND');
  check(!windows || basename(exe).toLowerCase() === name, 'UNSUPPORTED_LAUNCHER');
  return exe;
}

export function adapters(config, tmp) {
  const blocked = Object.values(config.sites).map(s => s.tokenEnv).filter(Boolean);
  return Object.fromEntries(seats.map(seat => {
    const driver = drivers[seat];
    const local = config.agents[seat];
    let exe;
    return [seat, {
      async inspect(signal) {
        const report = { supported: false, version: 'unknown', model: local.model, path: null,
          ...(seat === 'hermes' ? { provider: local.provider } : {}) };
        try {
          exe = null;
          report.path = executable(seat, local.launcher);
          await temporary(tmp, async cwd => {
            const read = args => capture({ exe: report.path, args }, { cwd, seat, blocked, signal, timeoutMs: 15000 });
            const banner = await read(['--version']);
            const version = /\bv?(\d+\.\d+\.\d+(?:[-+.][a-zA-Z0-9.-]+)?)/.exec(banner)?.[1];
            check(version, 'UNKNOWN_VERSION');
            report.version = version;
            await driver.inspect(read, local, cwd);
          });
          exe = report.path;
          report.supported = true;
        } catch (e) { report.reason = fault(e, 'PREFLIGHT_FAILED').code; }
        return report;
      },
      invoke(job) {
        check(exe, 'PREFLIGHT_FAILED');
        return temporary(tmp, cwd => {
          const spec = driver.build({ ...job, cwd }, local);
          return capture({ ...spec, exe }, { ...job, seat, blocked, cwd });
        });
      },
    }];
  }));
}

export async function inspect(registry, signal) {
  return Object.fromEntries(await Promise.all(seats.map(async s => [s, await registry[s].inspect(signal)])));
}
