#!/usr/bin/env node

import { loadConfig } from '../src/config.js';
import { deploy, restart } from '../src/deploy.js';
import { createInterface } from 'node:readline/promises';
import { stdin as input, stdout as output } from 'node:process';

const args = process.argv.slice(2);
const command = args[0] ?? 'help';
const dryRun = args.includes('--dry-run');

function help() {
  console.log(`
AutoDeploy V3

Uso:
  autodeploy deploy
  autodeploy deploy --dry-run
  autodeploy deploy --include-env
  autodeploy restart
  autodeploy help

Fluxo:
  manifest SHA-256 -> SFTP incremental -> build -> ativa current -> restart -> health check
  se restart/health falhar -> rollback automático

  restart reinicia a release ativa sem enviar arquivos.

Configuração:
  Crie deploy.config.json na raiz do projeto.
`);
}

async function askIncludeEnv() {
  if (args.includes('--include-env')) return true;
  if (!input.isTTY) return false;
  const terminal = createInterface({ input, output });
  try {
    const answer = await terminal.question('Deseja enviar arquivos .env neste deploy? [s/N] ');
    return /^(s|sim|y|yes)$/i.test(answer.trim());
  } finally {
    terminal.close();
  }
}

try {
  if (command === 'deploy') {
    const config = loadConfig(process.cwd());
    // Com docker.envFile o .env vive somente na VPS e a release recebe um
    // symlink para ele. Perguntar aqui seria oferecer uma escolha que o deploy
    // descarta depois — e imprimir "serão enviados" seria simplesmente falso.
    // Com docker.envFile o .env vive fora das releases. A CLI cria esse arquivo
    // no primeiro deploy a partir do local; responder que sim aqui é o que
    // autoriza sobrescrever um que já exista na VPS.
    const persistentEnv = config.runtime === 'docker' && Boolean(config.docker.envFile);
    const includeEnv = await askIncludeEnv();
    console.log(persistentEnv
      ? (includeEnv
        ? `→ .env local será gravado em ${config.docker.envFile} na VPS.`
        : `→ .env fica somente na VPS (${config.docker.envFile}); criado a partir do local se ainda não existir.`)
      : includeEnv ? '→ Arquivos .env serão enviados nesta execução.' : '→ Arquivos .env continuarão protegidos/ignorados.');
    await deploy(config, { dryRun, includeEnv });
  } else if (command === 'restart') {
    const config = loadConfig(process.cwd());
    await restart(config);
  } else {
    help();
  }
} catch (error) {
  console.error(`\n✗ ${error.message}\n`);
  process.exit(1);
}
