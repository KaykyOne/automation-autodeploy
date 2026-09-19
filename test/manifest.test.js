import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { diffManifests } from '../src/diff.js';
import { createManifest } from '../src/scanner.js';
import { validateRelativeFile } from '../src/deploy.js';
import { loadConfig } from '../src/config.js';

test('classifica arquivos adicionados, modificados, removidos e inalterados', () => {
  const previous = {
    'src/a.js': { hash: '111', size: 1 },
    'src/b.js': { hash: '222', size: 2 },
    'src/c.js': { hash: '333', size: 3 }
  };
  const current = {
    'src/a.js': { hash: '111', size: 1 },
    'src/b.js': { hash: '999', size: 2 },
    'src/d.js': { hash: '444', size: 4 }
  };
  assert.deepEqual(diffManifests(previous, current), {
    added: ['src/d.js'], modified: ['src/b.js'], deleted: ['src/c.js'], unchanged: ['src/a.js']
  });
});

test('scanner cria manifest SHA-256 e respeita ignore', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'autodeploy-test-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await fs.mkdir(path.join(root, 'src'));
  await fs.mkdir(path.join(root, 'node_modules'));
  await fs.writeFile(path.join(root, 'src', 'index.js'), 'console.log(1)');
  await fs.writeFile(path.join(root, 'node_modules', 'ignored.js'), 'ignored');
  await fs.writeFile(path.join(root, '.env.local'), 'secret');
  const manifest = await createManifest(root, ['node_modules', '.env.*']);
  assert.deepEqual(Object.keys(manifest), ['src/index.js']);
  assert.equal(manifest['src/index.js'].size, 14);
  assert.match(manifest['src/index.js'].hash, /^[a-f0-9]{64}$/);
});

test('scanner preserva segmentos de rota do Next.js', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'autodeploy-next-routes-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const route = path.join(root, 'apps', 'storefront', 'src', '[countryCode]', '(main)', 'categories', '[...category]');
  await fs.mkdir(route, { recursive: true });
  await fs.writeFile(path.join(route, 'page.tsx'), 'export default function Page() {}');

  const manifest = await createManifest(root, ['node_modules', '.next']);
  assert.deepEqual(Object.keys(manifest), [
    'apps/storefront/src/[countryCode]/(main)/categories/[...category]/page.tsx'
  ]);
});

test('validação rejeita traversal sem rejeitar nomes literais do Next.js', () => {
  assert.equal(validateRelativeFile('[...category]/page.tsx'), '[...category]/page.tsx');
  assert.equal(validateRelativeFile('(main)/[countryCode]/page.tsx'), '(main)/[countryCode]/page.tsx');
  assert.throws(() => validateRelativeFile('../secret.txt'), /Caminho de arquivo/);
  assert.throws(() => validateRelativeFile('routes/../../secret.txt'), /Caminho de arquivo/);
});

test('configura .env persistente do Docker e nunca inclui data nas releases', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'autodeploy-config-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await fs.writeFile(path.join(root, 'deploy.config.json'), JSON.stringify({
    name: '99-scrapper', host: 'example.test', user: 'deploy', remotePath: '/opt/apps/99-scrapper', runtime: 'docker',
    persistentPaths: ['data'],
    docker: {
      envFile: '/opt/apps/99-scrapper/.env',
      requiredEnv: ['POSTGRES_PASSWORD', 'POSTGRES_USER', 'POSTGRES_DB', 'POSTGRES_HOST_PORT', 'APP_DATA_DIR']
    }
  }));

  const config = loadConfig(root);
  assert.equal(config.docker.envFile, '/opt/apps/99-scrapper/.env');
  assert.deepEqual(config.docker.requiredEnv, ['POSTGRES_PASSWORD', 'POSTGRES_USER', 'POSTGRES_DB', 'POSTGRES_HOST_PORT', 'APP_DATA_DIR']);
  assert.deepEqual(config.persistentPaths, ['data']);
  assert.ok(config.ignore.includes('data'));
});

test('rejeita .env Docker fora do diretório remoto', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'autodeploy-config-invalid-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await fs.writeFile(path.join(root, 'deploy.config.json'), JSON.stringify({
    host: 'example.test', user: 'deploy', remotePath: '/opt/apps/99-scrapper', runtime: 'docker',
    docker: { envFile: '/etc/environment' }
  }));

  assert.throws(() => loadConfig(root), /docker\.envFile/);
});
