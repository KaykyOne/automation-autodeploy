#!/usr/bin/env node

import { loadConfig } from '../src/config.js';
import { deploy } from '../src/deploy.js';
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
  autodeploy help

Fluxo:
  manifest SHA-256 -> SFTP incremental -> build -> ativa current -> restart -> health check
  se restart/health falhar -> rollback automático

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
    const includeEnv = await askIncludeEnv();
    console.log(includeEnv ? '→ Arquivos .env serão enviados nesta execução.' : '→ Arquivos .env continuarão protegidos/ignorados.');
    await deploy(config, { dryRun, includeEnv });
  } else {
    help();
  }
} catch (error) {
  console.error(`\n✗ ${error.message}\n`);
  process.exit(1);
}
