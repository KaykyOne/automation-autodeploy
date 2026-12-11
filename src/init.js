import fs from 'node:fs';
import path from 'node:path';
import { createInterface } from 'node:readline/promises';
import { stdin as input, stdout as output } from 'node:process';
import { readServers, saveServer, SERVERS_FILE } from './config.js';
import { detectBuild, detectComposeFile, detectName, detectPm2Script, detectRuntime, slugify } from './detect.js';
import { skillMarkdown } from './skill.js';

export const SKILL_FILE = 'AUTODEPLOY.md';

function ensureGitignore(cwd, entries) {
  const file = path.join(cwd, '.gitignore');
  const current = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
  const lines = new Set(current.split(/\r?\n/).map((line) => line.trim()));
  const missing = entries.filter((entry) => !lines.has(entry));
  if (!missing.length) return [];
  fs.writeFileSync(file, `${current}${current && !current.endsWith('\n') ? '\n' : ''}${missing.join('\n')}\n`);
  return missing;
}

export async function init(cwd, flags) {
  const configPath = path.join(cwd, 'deploy.config.json');
  const skillPath = path.join(cwd, SKILL_FILE);
  if (fs.existsSync(configPath) && !flags.force) {
    throw new Error('deploy.config.json já existe. Use --force para sobrescrever.');
  }

  const interactive = input.isTTY && !flags.yes;
  const terminal = interactive ? createInterface({ input, output }) : null;
  const ask = async (question, fallback = '') => {
    if (!terminal) return fallback;
    const answer = (await terminal.question(`${question}${fallback ? ` [${fallback}]` : ''}: `)).trim();
    return answer || fallback;
  };

  try {
    const runtime = flags.runtime ?? detectRuntime(cwd);
    if (!runtime) throw new Error('Não achei docker-compose.yml nem package.json aqui. Informe --runtime docker|pm2.');
    const name = flags.name ?? await ask('Nome do projeto', detectName(cwd));
    console.log(`→ Runtime detectado: ${runtime}`);

    const config = { name: slugify(name) };

    // Servidor: perfil global (host/user/chave uma vez só) ou dados no próprio projeto.
    const servers = readServers();
    let server = flags.server;
    if (!server && Object.keys(servers).length && interactive) {
      server = await ask(`Servidor salvo (${Object.keys(servers).join(', ')}) ou vazio para novo`, '');
    }
    if (server) {
      if (!servers[server]) throw new Error(`Servidor "${server}" não existe em ${SERVERS_FILE}. Cadastre com: autodeploy server add ${server}`);
      config.server = server;
    } else {
      const host = flags.host ?? await ask('IP/host da VPS');
      const user = flags.user ?? await ask('Usuário SSH', 'root');
      const port = Number(flags.port ?? await ask('Porta SSH', '22'));
      if (!host) throw new Error('Informe o host da VPS (--host).');
      Object.assign(config, { host, user, ...(port !== 22 ? { port } : {}) });
      if (interactive) {
        const profile = await ask('Salvar como servidor reutilizável? Nome (vazio = não)', '');
        if (profile) { saveServer(profile, { host, user, port }); config.server = profile; delete config.host; delete config.user; delete config.port; console.log(`✓ Servidor "${profile}" salvo em ${SERVERS_FILE}`); }
      }
    }

    config.runtime = runtime;
    if (runtime === 'docker') {
      config.persistentPaths = 'auto';
      config.docker = fs.existsSync(path.join(cwd, '.env')) ? { envFile: true, requiredEnv: 'auto' } : {};
      const compose = detectComposeFile(cwd);
      if (compose && compose !== 'docker-compose.yml') config.docker.composeFile = compose;
    } else {
      const script = flags.script ?? detectPm2Script(cwd) ?? await ask('Arquivo de entrada do PM2', 'index.js');
      config.pm2 = { script };
      config.commands = { build: detectBuild(cwd) };
    }
    const healthUrl = flags.health ?? await ask('URL do health check na VPS (vazio = sem health check)', '');
    if (healthUrl) config.health = { url: healthUrl };

    fs.writeFileSync(configPath, `${JSON.stringify(config, null, 2)}\n`);
    console.log('✓ deploy.config.json criado');

    const skillExists = fs.existsSync(skillPath);
    if (!skillExists || flags.force) {
      fs.writeFileSync(skillPath, skillMarkdown(config, { remotePath: `/opt/apps/${config.name}` }));
      console.log(`✓ ${SKILL_FILE} criado (instruções de deploy para IAs)`);
    } else {
      console.log(`• ${SKILL_FILE} já existe; mantido (use --force para recriar)`);
    }
    const added = ensureGitignore(cwd, ['deploy.config.json', '.autodeploy-last.log']);
    if (added.length) console.log(`✓ .gitignore: ${added.join(', ')}`);

    console.log('\nPróximos passos:\n  autodeploy doctor           # confere a VPS\n  autodeploy deploy --dry-run # mostra o que seria enviado\n  autodeploy deploy');
  } finally { terminal?.close(); }
}

export async function serverAdd(name, flags) {
  if (!name) throw new Error('Uso: autodeploy server add <nome> [--host IP --user USUARIO --port 22 --key ~/.ssh/id]');
  const interactive = input.isTTY && !flags.yes;
  const terminal = interactive ? createInterface({ input, output }) : null;
  const ask = async (question, fallback = '') => terminal ? ((await terminal.question(`${question}${fallback ? ` [${fallback}]` : ''}: `)).trim() || fallback) : fallback;
  try {
    const host = flags.host ?? await ask('IP/host da VPS');
    const user = flags.user ?? await ask('Usuário SSH', 'root');
    const port = Number(flags.port ?? await ask('Porta SSH', '22'));
    const privateKey = flags.key ?? await ask('Chave privada (vazio = automática)', '');
    if (!host) throw new Error('Informe o host (--host).');
    saveServer(name, { host, user, port, ...(privateKey ? { privateKey } : {}) });
    console.log(`✓ Servidor "${name}" salvo em ${SERVERS_FILE}. Use "server": "${name}" no deploy.config.json.`);
  } finally { terminal?.close(); }
}

export function serverList() {
  const servers = readServers();
  const names = Object.keys(servers);
  if (!names.length) return console.log(`Nenhum servidor salvo. Cadastre com: autodeploy server add <nome>`);
  for (const name of names) console.log(`${name.padEnd(20)} ${servers[name].user}@${servers[name].host}:${servers[name].port ?? 22}`);
}
