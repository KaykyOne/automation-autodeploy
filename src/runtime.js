import { exec } from './ssh.js';

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
export const quote = (value) => `'${String(value).replaceAll("'", "'\\''")}'`;

export function runtimeCommand(config, { noCache = false } = {}) {
  if (config.runtime === 'pm2') {
    if (config.pm2.restartCommand) return config.pm2.restartCommand;
    const name = config.pm2.name ?? config.name;
    // `pm2 restart` reaproveita o cwd da primeira inicialização, que é o caminho
    // real de uma release antiga (o shell resolve o symlink `current`). Recriar o
    // processo a partir de `current` garante que a release nova é a que roda.
    return `pm2 delete ${quote(name)} >/dev/null 2>&1 || true; pm2 start ${quote(config.pm2.script)} --name ${quote(name)} --update-env`;
  }
  const compose = dockerComposeCommand(dockerIdentity(config));
  // `up` não oferece --no-cache. No modo force, o build precisa ocorrer
  // separadamente antes de subir os containers.
  const up = config.docker.force || noCache ? `${compose} build --no-cache && ${compose} up -d` : `${compose} up -d${config.docker.build === false ? '' : ' --build'}`;
  return config.docker.envFile ? `${dockerEnvSetup(dockerIdentity(config))} ${compose} config --quiet && ${up}` : up;
}
export function restartCommand(config) {
  if (config.runtime === 'pm2') return runtimeCommand(config);
  const identity = dockerIdentity(config);
  const compose = dockerComposeCommand(identity);
  return identity.envFile ? `${dockerEnvSetup(identity)} ${compose} config --quiet && ${compose} restart` : `${compose} restart`;
}
export function dockerIdentity(config) {
  if (config.runtime !== 'docker') return null;
  return {
    projectName: config.docker.projectName ?? config.name.replace(/[^a-zA-Z0-9_-]/g, '-'),
    composeFile: config.docker.composeFile ?? null,
    envFile: config.docker.envFile ?? null,
    requiredEnv: config.docker.requiredEnv ?? []
  };
}
export function sameDockerIdentity(first, second) {
  return first?.projectName === second?.projectName
    && first?.composeFile === second?.composeFile
    && first?.envFile === second?.envFile
    && JSON.stringify(first?.requiredEnv ?? []) === JSON.stringify(second?.requiredEnv ?? []);
}
export function dockerComposeCommand(identity) {
  return `docker compose${identity.envFile ? ` --env-file ${quote(identity.envFile)}` : ''} -p ${quote(identity.projectName)}${identity.composeFile ? ` -f ${quote(identity.composeFile)}` : ''}`;
}
export function dockerEnvSetup(identity) {
  // Cada variável obrigatória falha com o próprio nome. Um `test -n` solto sai com
  // código 1 e nenhuma mensagem, e ninguém consegue dizer o que faltou.
  const required = identity.requiredEnv
    .map((name) => ` [ -n "\$${name}" ] || { echo ${quote(`Variável obrigatória vazia ou ausente em ${identity.envFile}: ${name}`)} >&2; exit 1; };`)
    .join('');
  return `[ -r ${quote(identity.envFile)} ] || { echo ${quote(`Arquivo de variáveis não encontrado ou ilegível: ${identity.envFile}`)} >&2; exit 1; }; set -a; . ${quote(identity.envFile)}; set +a;${required}`;
}
export function dockerDownCommand(identity) {
  return `${identity.envFile ? `${dockerEnvSetup(identity)} ` : ''}${dockerComposeCommand(identity)} down --remove-orphans`;
}
export function dockerStartCommand(identity) {
  const compose = dockerComposeCommand(identity);
  return identity.envFile ? `${dockerEnvSetup(identity)} ${compose} config --quiet && ${compose} up -d` : `${compose} up -d`;
}

export async function healthCheck(client, config, current, onAttempt = () => {}) {
  if (!config.healthCheck) return;
  const timeout = Math.max(1, Number(config.healthCheck.timeoutSeconds ?? Math.ceil((config.healthCheck.timeout ?? 5000) / 1000)));
  const tries = Math.max(1, Number(config.healthCheck.retries ?? Math.ceil((config.healthCheck.timeout ?? 30000) / (config.healthCheck.interval ?? config.healthCheck.intervalMs ?? 2000))));
  const command = config.healthCheck.command ?? `curl -fsS --max-time ${timeout} ${quote(config.healthCheck.url)} >/dev/null`;
  let error;
  for (let i = 1; i <= tries; i++) { onAttempt(i, tries, error); try { await exec(client, `cd ${quote(current)} && ${command}`); return i; } catch (caught) { error = caught; if (i < tries) await sleep(Number(config.healthCheck.interval ?? config.healthCheck.intervalMs ?? 2000)); } }
  const failure = new Error(`Health check falhou: ${error.message}`);
  Object.assign(failure, { command: error.command, exitCode: error.exitCode, stderr: error.stderr, stdout: error.stdout });
  throw failure;
}

export function statusCommand(config) {
  if (config.runtime === 'pm2') return `pm2 describe ${quote(config.pm2.name ?? config.name)}`;
  const identity = dockerIdentity(config);
  const compose = dockerComposeCommand(identity);
  return identity.envFile ? `${dockerEnvSetup(identity)} ${compose} ps` : `${compose} ps`;
}
export function logsCommand(config, { follow = false, tail = 200 } = {}) {
  if (config.runtime === 'pm2') {
    return `pm2 logs ${quote(config.pm2.name ?? config.name)} --lines ${Number(tail)}${follow ? '' : ' --nostream'}`;
  }
  const identity = dockerIdentity(config);
  const compose = dockerComposeCommand(identity);
  const logs = `${compose} logs --tail ${Number(tail)}${follow ? ' -f' : ''}`;
  return identity.envFile ? `${dockerEnvSetup(identity)} ${logs}` : logs;
}
