#!/usr/bin/env node

import { parseArgs } from 'node:util';
import { createInterface } from 'node:readline/promises';
import { stdin as input, stdout as output } from 'node:process';
import { loadConfig } from '../src/config.js';
import { deploy, restart, unlock } from '../src/deploy.js';
import { doctor, logs, releases, rollback, status } from '../src/ops.js';
import { init, serverAdd, serverList } from '../src/init.js';
import { setCommandLogger } from '../src/ssh.js';
import * as ui from '../src/ui.js';

setCommandLogger(ui.log);

const { values: flags, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    'dry-run': { type: 'boolean' },
    'include-env': { type: 'boolean' },
    yes: { type: 'boolean', short: 'y' },
    force: { type: 'boolean' },
    follow: { type: 'boolean', short: 'f' },
    tail: { type: 'string' },
    host: { type: 'string' },
    user: { type: 'string' },
    port: { type: 'string' },
    key: { type: 'string' },
    name: { type: 'string' },
    server: { type: 'string' },
    runtime: { type: 'string' },
    script: { type: 'string' },
    health: { type: 'string' }
  }
});
const [command = 'help', ...rest] = positionals;

function help() {
  console.log(`
AutoDeploy V3

Começar:
  autodeploy init                 cria deploy.config.json + AUTODEPLOY.md (instruções para IA)
  autodeploy doctor               confere a VPS (SSH, docker/pm2, permissões)

Dia a dia:
  autodeploy deploy [--dry-run] [--yes] [--include-env] [--force]
  autodeploy status
  autodeploy logs [-f] [--tail 200]
  autodeploy restart
  autodeploy releases
  autodeploy rollback [id]
  autodeploy unlock               libera lock de deploy interrompido

Servidores reutilizáveis (host/user/chave uma vez só, em ~/.autodeploy/servers.json):
  autodeploy server add <nome> [--host IP --user USER --port 22 --key ~/.ssh/id]
  autodeploy server list

Flags: --yes/-y não pergunta nada (CI, IA)
       --force no deploy: release completa do zero, mesmo sem mudanças (com .env, reenvia o local)
       --force no init: sobrescreve config e AUTODEPLOY.md
Fluxo: manifest SHA-256 -> SFTP incremental -> build -> ativa current -> restart -> health check
       se restart/health falhar -> rollback automático
`);
}

// "ask" pergunta (só em terminal interativo); "never" e "overwrite" vêm do config.
// --include-env sempre vale, e --yes nunca envia .env por conta própria.
async function resolveIncludeEnv(config) {
  if (flags['include-env'] || config.envPolicy === 'overwrite') return true;
  if (config.envPolicy === 'never' || flags.yes || !input.isTTY) return false;
  const terminal = createInterface({ input, output });
  try {
    const answer = await terminal.question('Deseja enviar arquivos .env neste deploy? [s/N] ');
    return /^(s|sim|y|yes)$/i.test(answer.trim());
  } finally {
    terminal.close();
  }
}

function load() {
  const config = loadConfig(process.cwd());
  for (const warning of config.warnings) console.warn(`⚠ ${warning}`);
  for (const note of config.notes) console.log(`• ${note}`);
  return config;
}

try {
  if (command === 'init') await init(process.cwd(), flags);
  else if (command === 'server') {
    if (rest[0] === 'add') await serverAdd(rest[1], flags);
    else if (rest[0] === 'list') serverList();
    else help();
  } else if (command === 'deploy') {
    const config = load();
    const includeEnv = await resolveIncludeEnv(config);
    // Com docker.envFile o .env vive somente na VPS e a release recebe um symlink.
    // A CLI cria esse arquivo no primeiro deploy; incluir o .env é o que autoriza
    // sobrescrever um que já exista.
    const persistentEnv = config.runtime === 'docker' && Boolean(config.docker.envFile);
    console.log(persistentEnv
      ? (includeEnv
        ? `→ .env local será gravado em ${config.docker.envFile} na VPS.`
        : `→ .env fica somente na VPS (${config.docker.envFile}); criado a partir do local se ainda não existir.`)
      : includeEnv ? '→ Arquivos .env serão enviados nesta execução.' : '→ Arquivos .env continuarão protegidos/ignorados.');
    await deploy(config, { dryRun: flags['dry-run'], includeEnv, force: flags.force });
  } else if (command === 'restart') await restart(load());
  else if (command === 'unlock') await unlock(load());
  else if (command === 'doctor') await doctor(load());
  else if (command === 'status') await status(load());
  else if (command === 'releases') await releases(load());
  else if (command === 'rollback') await rollback(load(), rest[0]);
  else if (command === 'logs') await logs(load(), { follow: flags.follow, tail: Number(flags.tail ?? 200) });
  else help();
  if (['deploy', 'restart'].includes(command) && !flags['dry-run']) ui.flushLog();
} catch (error) {
  // Falhas dentro de uma etapa ganham relatório (etapa, quando, onde, comando, saída);
  // erros de uso/configuração continuam sendo uma linha só.
  console.error(error.step || error.command ? ui.failureReport(error) : `\n✗ ${error.message}\n`);
  process.exit(1);
}
