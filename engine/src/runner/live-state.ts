import { closeSync, constants, fchmodSync, openSync } from 'node:fs';
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { ENGINE_DIR } from '../config.ts';
import type { PreflightSnapshot } from '../exec/preflight.ts';
import { openStateStore } from '../store/index.ts';
import { prepareLiveState } from './engine.ts';

// A second runner can use a different dashboard port or state directory. Claim the signer
// before opening its journals. Windows named pipes and Linux abstract sockets die with the process.
async function claim(name: string) {
  if (process.platform === 'darwin') return claimFile(name);
  const path = process.platform === 'win32' ? `\\\\.\\pipe\\${name}`
    : process.platform === 'linux' ? `\0${name}` : join(tmpdir(), name + '.sock');
  const server = createServer(socket => socket.destroy());
  await new Promise<void>((resolve, reject) => {
    server.once('error', () => reject(new Error('Cannot claim operator lock; check for another running live engine')));
    server.listen(path, resolve);
  });
  return () => new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
}

// macOS has neither. A socket file under tmpdir() exceeds its 104-byte path limit there and would
// outlive a killed process, so the claim is a kernel lock taken with the open: the kernel drops it
// when the process dies. node:fs does not export O_EXLOCK (0x20 in <sys/fcntl.h>). /var/tmp holds
// files kept between reboots (hier(7)) and is the same path for every runner whatever its TMPDIR.
// The empty file stays after release. The kernel resolves the path before it locks, so a runner
// that already found a removed file could lock it while the next one creates and locks a new file.
// For the same reason, deleting the file by hand while an engine runs defeats the claim.
function claimFile(name: string) {
  const path = `/var/tmp/${name}.lock`;
  let fd: number;
  try {
    fd = openSync(path, constants.O_CREAT | constants.O_NOFOLLOW | constants.O_NONBLOCK | 0x20, 0o644);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    throw new Error('Cannot claim operator lock; '
      + (code === 'EAGAIN' ? 'check for another running live engine' : `${code} opening ${path}`));
  }
  // Keep the file readable whatever the creator's umask, so another account can claim it later.
  try { fchmodSync(fd, 0o644); } catch { /* another account owns the file */ }
  return async () => closeSync(fd);
}

export async function claimLiveExecution(snapshot: PreflightSnapshot) {
  const signer = await claim(`hsk-operator-${snapshot.chainId}-${snapshot.operator.toLowerCase()}`);
  try {
    const venue = await claim(`hsk-executor-${snapshot.chainId}-${snapshot.executorAddress.toLowerCase()}`);
    return async () => { try { await venue(); } finally { await signer(); } };
  } catch (error) {
    await signer();
    throw error;
  }
}

export async function openLiveState(snapshot: PreflightSnapshot, stateDir?: string) {
  const address = snapshot.executorAddress.toLowerCase();
  const dir = resolve(stateDir ?? join(ENGINE_DIR, 'data', 'live', snapshot.evidence.replaceAll(' ', '-'), address));
  await mkdir(dir, { recursive: true });
  const identity = JSON.stringify({ chainId: snapshot.chainId, evidence: snapshot.evidence, executor: address,
    forkIdentity: snapshot.forkIdentity });
  const marker = join(dir, 'live-identity.json');
  const files = await readdir(dir);
  if (files.includes('live-identity.json')) {
    if ((await readFile(marker, 'utf8')).trim() !== identity) throw new Error('Live state belongs to another chain or executor');
  } else {
    if (files.length) throw new Error('Live state requires an empty directory or a matching live identity');
    await writeFile(marker, identity + '\n', { flag: 'wx', flush: true });
  }
  const store = await openStateStore({ dir });
  await prepareLiveState(store);
  return { store, dir };
}
