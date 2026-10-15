import fs from 'node:fs';
import path from 'node:path';

export const COMPOSE_FILES = ['docker-compose.yml', 'docker-compose.yaml', 'compose.yml', 'compose.yaml'];

export function slugify(value) {
  return String(value).replace(/^@[^/]+\//, '').toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '') || 'app';
}

function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
}

export function readPackage(cwd) {
  return readJson(path.join(cwd, 'package.json'));
}

export function detectName(cwd) {
  return slugify(readPackage(cwd)?.name ?? path.basename(path.resolve(cwd)));
}

export function detectComposeFile(cwd) {
  return COMPOSE_FILES.find((file) => fs.existsSync(path.join(cwd, file))) ?? null;
}

export function detectRuntime(cwd) {
  if (detectComposeFile(cwd)) return 'docker';
  if (readPackage(cwd)) return 'pm2';
  return null;
}

export function detectPm2Script(cwd) {
  const pkg = readPackage(cwd);
  const candidates = [pkg?.main, 'dist/index.js', 'build/index.js', 'src/index.js', 'index.js', 'server.js', 'app.js'].filter(Boolean);
  return candidates.find((file) => fs.existsSync(path.join(cwd, file))) ?? null;
}

export function detectBuild(cwd) {
  const pkg = readPackage(cwd);
  if (!pkg) return [];
  const lock = fs.existsSync(path.join(cwd, 'package-lock.json'));
  const install = lock ? 'npm ci' : 'npm install';
  return pkg.scripts?.build ? [install, 'npm run build'] : [install];
}

/**
 * Lê o Compose sem parser de YAML (zero dependências) e devolve:
 * - requiredEnv: variáveis `${VAR}` sem valor padrão, que o Compose exige;
 * - bindDirs: diretórios de raiz usados em bind mounts relativos (`./data:/app/data`).
 * É uma heurística: o deploy imprime o que deduziu para você conferir.
 */
export function composeHints(text) {
  const requiredEnv = new Set();
  for (const [, name, modifier] of text.matchAll(/\$\{([A-Za-z_][A-Za-z0-9_]*)([^}]*)\}/g)) {
    if (!/^:?[-+]/.test(modifier)) requiredEnv.add(name);
  }
  const bindDirs = new Set();
  for (const [, source, , mode] of text.matchAll(/^\s*-\s*["']?\.\/([^:"'\s]+)(:)[^"'\s]*?(:ro)?["']?\s*$/gm)) {
    if (mode) continue;
    const [root] = source.split('/');
    if (root && root !== '.' && root !== '..') bindDirs.add(root);
  }
  return { requiredEnv: [...requiredEnv], bindDirs: [...bindDirs] };
}

/** Diretórios de bind mount só viram persistentPaths quando não parecem código-fonte. */
export function inferPersistentPaths(cwd, bindDirs) {
  let gitignore = '';
  try { gitignore = fs.readFileSync(path.join(cwd, '.gitignore'), 'utf8'); } catch { /* sem .gitignore */ }
  const ignoredByGit = new Set(gitignore.split(/\r?\n/).map((line) => line.trim().replace(/^\//, '').replace(/\/$/, '')).filter(Boolean));
  return bindDirs.filter((dir) => !fs.existsSync(path.join(cwd, dir)) || ignoredByGit.has(dir));
}
