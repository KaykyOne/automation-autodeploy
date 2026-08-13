import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { diffManifests } from '../src/diff.js';
import { createManifest } from '../src/scanner.js';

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
