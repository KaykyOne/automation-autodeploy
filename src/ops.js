import path from 'node:path';
import { connect, exec, stream } from './ssh.js';
import { assertInside, currentRelease, paths } from './deploy.js';
import { healthCheck, logsCommand, quote, runtimeCommand, statusCommand } from './runtime.js';

async function withClient(config, task) {
  const client = await connect(config);
  try { return await task(client); } finally { client.end(); }
}

async function listReleases(client, projectPaths) {
  const out = (await exec(client, `find ${quote(projectPaths.releases)} -mindepth 1 -maxdepth 1 -type d -printf '%f\\n' 2>/dev/null | sort -r`)).stdout;
  return out.split(/\r?\n/).filter(Boolean);
}

export function releases(config) {
  return withClient(config, async (client) => {
    const projectPaths = paths(config, 'x');
    const active = await currentRelease(client, projectPaths.current, projectPaths.releases);
    const ids = await listReleases(client, projectPaths);
    if (!ids.length) return console.log('Nenhuma release encontrada.');
    for (const id of ids) console.log(`${active && path.posix.basename(active) === id ? '●' : ' '} ${id}`);
    console.log('\n● = release ativa');
  });
}

export function rollback(config, target) {
  return withClient(config, async (client) => {
    const projectPaths = paths(config, 'x');
    const active = await currentRelease(client, projectPaths.current, projectPaths.releases);
    const ids = await listReleases(client, projectPaths);
    const activeId = active && path.posix.basename(active);
    const destination = target ?? ids[ids.indexOf(activeId) + 1];
    if (!destination || !ids.includes(destination)) {
      throw new Error(target ? `Release "${target}" não existe. Veja: autodeploy releases` : 'Não há release anterior para voltar.');
    }
    if (destination === activeId) throw new Error('Essa já é a release ativa.');
    const release = assertInside(projectPaths.releases, `${projectPaths.releases}/${destination}`);
    console.log(`→ Voltando ${activeId ?? '(nenhuma)'} → ${destination}`);
    await exec(client, `ln -sfnT ${quote(release)} ${quote(projectPaths.current)}`);
    try {
      await exec(client, `cd ${quote(projectPaths.current)} && ${runtimeCommand(config)}`);
      await healthCheck(client, config, projectPaths.current);
    } catch (error) {
      if (active) await exec(client, `ln -sfnT ${quote(active)} ${quote(projectPaths.current)}`);
      throw new Error(`Rollback falhou (${error.message}). O link current voltou para ${activeId}; rode "autodeploy restart" se precisar.`);
    }
    console.log(`✓ Release ativa: ${destination}`);
  });
}

export function status(config) {
  return withClient(config, async (client) => {
    const projectPaths = paths(config, 'x');
    const active = await currentRelease(client, projectPaths.current, projectPaths.releases);
    console.log(`Release ativa: ${active ? path.posix.basename(active) : '(nenhuma)'}\n`);
    if (!active) return;
    try { console.log((await exec(client, `cd ${quote(projectPaths.current)} && ${statusCommand(config)}`)).stdout); }
    catch (error) { console.log(`⚠ ${error.message}`); }
    try { await healthCheck(client, { ...config, healthCheck: config.healthCheck && { ...config.healthCheck, retries: 1 } }, projectPaths.current); }
    catch (error) { console.log(`✗ ${error.message}`); }
  });
}

export function logs(config, { follow = false, tail = 200 } = {}) {
  return withClient(config, async (client) => {
    const projectPaths = paths(config, 'x');
    await stream(client, `cd ${quote(projectPaths.current)} && ${logsCommand(config, { follow, tail })}`);
  });
}

/** Confere na VPS o que o deploy vai precisar, antes de ele falhar no meio. */
export function doctor(config) {
  return withClient(config, async (client) => {
    let failures = 0;
    const check = async (label, command, { required = true, hint } = {}) => {
      try {
        const out = (await exec(client, command)).stdout.trim().split('\n')[0];
        console.log(`✓ ${label}${out ? `: ${out}` : ''}`);
      } catch {
        if (required) failures++;
        console.log(`${required ? '✗' : '⚠'} ${label} — ${hint ?? 'indisponível'}`);
      }
    };
    console.log(`SSH ${config.user}@${config.host}:${config.port} ✓\n`);
    await check('curl', 'curl --version | head -1', { required: Boolean(config.healthCheck?.url), hint: 'necessário para o health check por url' });
    if (config.runtime === 'docker') {
      await check('docker', 'docker --version', { hint: 'instale o Docker na VPS' });
      await check('docker compose', 'docker compose version', { hint: 'instale o plugin docker compose v2' });
      await check('permissão no Docker', 'docker info >/dev/null 2>&1 && echo ok', { hint: `adicione o usuário ao grupo docker: sudo usermod -aG docker ${config.user}` });
    } else {
      await check('node', 'node --version', { hint: 'instale o Node.js na VPS' });
      await check('npm', 'npm --version', { hint: 'instale o npm na VPS' });
      await check('pm2', 'pm2 --version', { hint: 'npm i -g pm2' });
    }
    await check(`escrita em ${config.remotePath}`,
      `mkdir -p ${quote(config.remotePath)} && test -w ${quote(config.remotePath)} && echo ok`,
      { hint: `sudo mkdir -p ${config.remotePath} && sudo chown ${config.user} ${config.remotePath}` });
    if (config.docker.envFile) {
      await check(`.env persistente (${config.docker.envFile})`, `test -f ${quote(config.docker.envFile)} && echo existe`,
        { required: false, hint: 'ainda não existe; será criado a partir do .env local no primeiro deploy' });
    }
    await check('lock de deploy', `test ! -d ${quote(`${config.remotePath}/.deploy.lock`)} && echo livre`,
      { required: false, hint: 'há um lock; se não há deploy rodando, use: autodeploy unlock' });
    console.log(failures ? `\n✗ ${failures} problema(s) a resolver antes do deploy.` : '\n✓ Tudo pronto para o deploy.');
    if (failures) process.exitCode = 1;
  });
}
