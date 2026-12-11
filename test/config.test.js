import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { loadConfig, unknownKeyWarnings } from '../src/config.js';
import { composeHints, inferPersistentPaths } from '../src/detect.js';
import { logsCommand, runtimeCommand } from '../src/runtime.js';
import { skillMarkdown } from '../src/skill.js';

function project(files, config) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'autodeploy-'));
  for (const [name, content] of Object.entries(files)) fs.writeFileSync(path.join(dir, name), content);
  fs.writeFileSync(path.join(dir, 'deploy.config.json'), JSON.stringify(config));
  return dir;
}

test('config mínima recebe name, remotePath e porta por padrão', () => {
  const dir = project({ 'package.json': '{"name":"@x/Meu App"}' }, { host: '1.1.1.1', user: 'u', runtime: 'pm2', pm2: { script: 'i.js' } });
  const config = loadConfig(dir);
  assert.equal(config.name, 'meu-app');
  assert.equal(config.remotePath, '/opt/apps/meu-app');
  assert.equal(config.port, 22);
  assert.equal(config.envPolicy, 'ask');
});

test('avisa sobre chave com typo e sugere a correta', () => {
  const warnings = unknownKeyWarnings({ persistantPaths: ['data'], docker: { envFil: 'x' } });
  assert.match(warnings[0], /persistentPaths/);
  assert.match(warnings[1], /docker\.envFile/);
});

test('composeHints separa variáveis obrigatórias das com padrão e acha bind mounts', () => {
  const hints = composeHints('services:\n  a:\n    image: x:${TAG:-latest}\n    environment:\n      - DB=${POSTGRES_PASSWORD}\n    volumes:\n      - ./data:/app/data\n      - "./src:/app/src:ro"\n');
  assert.deepEqual(hints.requiredEnv, ['POSTGRES_PASSWORD']);
  assert.deepEqual(hints.bindDirs, ['data']);
});

test('docker.envFile:true e requiredEnv/persistentPaths "auto" são resolvidos', () => {
  const dir = project(
    { 'docker-compose.yml': 'services:\n  a:\n    environment:\n      - K=${SECRET}\n    volumes:\n      - ./data:/d\n' },
    { host: 'h', user: 'u', runtime: 'docker', name: 'app1', persistentPaths: 'auto', docker: { envFile: true, requiredEnv: 'auto' } }
  );
  const config = loadConfig(dir);
  assert.equal(config.docker.envFile, '/opt/apps/app1/.env');
  assert.deepEqual(config.docker.requiredEnv, ['SECRET']);
  assert.deepEqual(config.persistentPaths, ['data']);
  assert.ok(config.ignore.includes('data'));
});

test('bind mount de pasta de código-fonte não vira persistente', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'autodeploy-'));
  fs.mkdirSync(path.join(dir, 'src'));
  assert.deepEqual(inferPersistentPaths(dir, ['src', 'uploads']), ['uploads']);
});

test('envPolicy inválida é recusada', () => {
  const dir = project({}, { host: 'h', user: 'u', runtime: 'pm2', pm2: { script: 'i.js' }, envPolicy: 'talvez' });
  assert.throws(() => loadConfig(dir), /envPolicy/);
});

test('pm2 recria o processo em vez de restart (cwd da release antiga)', () => {
  const command = runtimeCommand({ runtime: 'pm2', name: 'a', pm2: { script: 'dist/i.js' } });
  assert.match(command, /pm2 delete 'a'/);
  assert.doesNotMatch(command, /pm2 restart/);
});

test('logs sem -f não prende o terminal', () => {
  assert.match(logsCommand({ runtime: 'pm2', name: 'a', pm2: {} }), /--nostream/);
});

test('AUTODEPLOY.md cita runtime e comandos', () => {
  const md = skillMarkdown({ name: 'a', host: 'h', user: 'u', runtime: 'docker' }, { remotePath: '/opt/apps/a' });
  assert.match(md, /^---\nname: autodeploy/);
  assert.match(md, /autodeploy deploy --dry-run/);
  assert.match(md, /Docker Compose/);
});

test('variável obrigatória ausente falha dizendo qual é (e não com código 1 mudo)', async () => {
  const { execFileSync, spawnSync } = await import('node:child_process');
  const { dockerEnvSetup } = await import('../src/runtime.js');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'autodeploy-env-'));
  const envFile = path.join(dir, '.env');
  fs.writeFileSync(envFile, 'A=1\nB=\n');
  const run = (names) => spawnSync('sh', ['-c', `${dockerEnvSetup({ envFile, requiredEnv: names })} echo ok`], { encoding: 'utf8' });
  assert.equal(run(['A']).stdout.trim(), 'ok');
  const missing = run(['A', 'B']);
  assert.notEqual(missing.status, 0);
  assert.match(missing.stderr, /vazia ou ausente.*: B/);
  assert.match(spawnSync('sh', ['-c', dockerEnvSetup({ envFile: path.join(dir, 'nope'), requiredEnv: [] })], { encoding: 'utf8' }).stderr, /não encontrado/);
  void execFileSync;
});

test('relatório de falha mostra etapa, comando, código e saída', async () => {
  const ui = await import('../src/ui.js');
  const { RemoteCommandError } = await import('../src/ssh.js');
  ui.setContext({ target: 'u@h:/opt/apps/x', release: '20260101-000000' });
  const error = new RemoteCommandError('docker compose config', 1, '', 'Variável obrigatória vazia ou ausente em /x/.env: SECRET');
  await assert.rejects(ui.step('Validando', async () => { throw error; }));
  const report = ui.failureReport(error, fs.mkdtempSync(path.join(os.tmpdir(), 'autodeploy-log-')));
  assert.match(report, /Falhou na etapa 1\/\?: Validando/);
  assert.match(report, /Comando: docker compose config/);
  assert.match(report, /Código de saída: 1/);
  assert.match(report, /SECRET/);
  assert.match(report, /u@h:\/opt\/apps\/x/);
});

test('noCache faz o build sem cache só quando pedido', () => {
  const docker = { runtime: 'docker', name: 'a', docker: {} };
  assert.doesNotMatch(runtimeCommand(docker), /--no-cache/);
  assert.match(runtimeCommand(docker, { noCache: true }), /build --no-cache.*up -d/);
});
