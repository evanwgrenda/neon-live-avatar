#!/usr/bin/env node
/**
 * Single-command dev supervisor launching both server (port 3001) and client (port 5173).
 * Forwards signals cleanly so neither process is orphaned on shutdown.
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const services = [
  { name: 'server', dir: path.join(rootDir, 'server'), color: '\x1b[38;5;208m' },
  { name: 'client', dir: path.join(rootDir, 'client'), color: '\x1b[38;5;222m' },
];

const reset = '\x1b[0m';
const children = [];
let shuttingDown = false;

function prefixStream(stream, label, color, target) {
  let buffer = '';
  stream.on('data', (chunk) => {
    buffer += chunk.toString();
    const lines = buffer.split(/\r?\n/);
    buffer = lines.pop() ?? '';
    for (const line of lines) {
      target.write(`${color}[${label}]${reset} ${line}\n`);
    }
  });
  stream.on('end', () => {
    if (buffer.length > 0) {
      target.write(`${color}[${label}]${reset} ${buffer}\n`);
    }
  });
}

function shutdown(exitCode = 0) {
  if (shuttingDown) return;
  shuttingDown = true;
  for (const child of children) {
    if (!child.killed) {
      child.kill('SIGTERM');
    }
  }
  setTimeout(() => {
    for (const child of children) {
      if (!child.killed) {
        child.kill('SIGKILL');
      }
    }
    process.exit(exitCode);
  }, 3000).unref();
}

process.on('SIGINT', () => shutdown(0));
process.on('SIGTERM', () => shutdown(0));

for (const svc of services) {
  if (!fs.existsSync(path.join(svc.dir, 'package.json'))) {
    console.error(`[dev] Missing ${svc.name}/package.json — cannot start ${svc.name}.`);
    shutdown(1);
    break;
  }

  const child = spawn('npm', ['run', 'dev'], {
    cwd: svc.dir,
    env: process.env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  children.push(child);
  prefixStream(child.stdout, svc.name, svc.color, process.stdout);
  prefixStream(child.stderr, svc.name, svc.color, process.stderr);

  child.on('exit', (code, signal) => {
    if (!shuttingDown) {
      console.error(
        `[dev] ${svc.name} exited unexpectedly (code=${code ?? 'null'}, signal=${signal ?? 'none'})`
      );
      shutdown(code && code !== 0 ? code : 1);
    }
  });
}
