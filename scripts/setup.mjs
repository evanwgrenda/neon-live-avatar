#!/usr/bin/env node
/**
 * Installs dependencies for both server/ and client/ cleanly.
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const packages = ['server', 'client'];

for (const pkg of packages) {
  const pkgDir = path.join(rootDir, pkg);
  if (!fs.existsSync(path.join(pkgDir, 'package.json'))) {
    console.log(`[setup] Skipping ${pkg}/ (no package.json found yet)`);
    continue;
  }
  console.log(`[setup] Installing dependencies in ${pkg}/...`);
  const res = spawnSync('npm', ['install'], {
    cwd: pkgDir,
    stdio: 'inherit',
    env: process.env,
  });
  if (res.status !== 0) {
    process.exit(res.status ?? 1);
  }
}

console.log('[setup] All workspace packages installed.');
