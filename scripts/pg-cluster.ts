/** Starts a private PostgreSQL cluster from the programs installed on this computer. */
import { spawn, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { appendFile, mkdir, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { dirname, join } from 'node:path';

const run = (program: string, args: string[]): Promise<void> =>
  new Promise((resolve, reject) => {
    // Output is dropped: on Windows the server would inherit a pipe and keep it open.
    const child = spawn(program, args, { stdio: 'ignore', windowsHide: true });
    child.on('error', () => reject(new Error(`${program} was not found. Install PostgreSQL 16 or newer.`)));
    child.on('exit', (code) => (code === 0 ? resolve() : reject(new Error(`${program} ended with code ${code}`))));
  });

export function hasPostgres(): boolean {
  return spawnSync('initdb', ['--version'], { stdio: 'ignore', windowsHide: true }).status === 0;
}

export const freePort = (wanted = 0): Promise<number> =>
  new Promise((resolve, reject) => {
    const server = createServer();
    server.on('error', reject);
    server.listen(wanted, 'localhost', () => {
      const { port } = server.address() as { port: number };
      server.close(() => resolve(port));
    });
  });

export const isFree = (port: number): Promise<boolean> =>
  freePort(port).then(
    () => true,
    () => false,
  );

export interface Cluster {
  directory: string;
  port: number;
  password: string;
}

export async function createCluster({ directory, port, password }: Cluster, temporary: boolean) {
  await mkdir(dirname(directory), { recursive: true });
  const passwordFile = `${directory}.password`;
  await writeFile(passwordFile, password, { mode: 0o600 });
  try {
    await run('initdb', [
      '-D', directory, '-U', 'postgres', '-A', 'scram-sha-256', `--pwfile=${passwordFile}`,
      '-E', 'UTF8', '--locale=C', ...(temporary ? ['--no-sync'] : []),
    ]);
  } finally {
    await rm(passwordFile, { force: true });
  }
  await appendFile(
    join(directory, 'postgresql.conf'),
    [
      '', `port = ${port}`, `listen_addresses = '127.0.0.1'`, `unix_socket_directories = ''`,
      'max_connections = 100', 'shared_buffers = 32MB',
      ...(temporary ? ['fsync = off', 'synchronous_commit = off', 'full_page_writes = off'] : []), '',
    ].join('\n'),
  );
}

export const isRunning = (directory: string): boolean =>
  existsSync(directory) &&
  spawnSync('pg_ctl', ['-D', directory, 'status'], { stdio: 'ignore', windowsHide: true }).status === 0;

export const startCluster = (directory: string): Promise<void> =>
  run('pg_ctl', ['-D', directory, '-l', `${directory}.log`, '-w', 'start']);

export const stopCluster = (directory: string): Promise<void> =>
  run('pg_ctl', ['-D', directory, '-m', 'fast', '-w', 'stop']);
