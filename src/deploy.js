import fs from 'node:fs';
import path from 'node:path';
import { createManifest, MANIFEST_FILE } from './scanner.js';
import { diffManifests } from './diff.js';
import { connect, exec, put, sftp, write } from './ssh.js';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const quote = (value) => `'${String(value).replaceAll("'", "'\\''")}'`;
const RUNTIME_STATE_FILE = '.autodeploy-runtime.json';

function releaseId() { return new Date().toISOString().replace(/[-:]/g, '').replace(/\..+/, '').replace('T', '-'); }
function paths(config, id) { const base = config.remotePath; return { base, releases: `${base}/releases`, shared: `${base}/shared`, current: `${base}/current`, release: `${base}/releases/${id}` }; }
function assertInside(base, target) {
  const normalizedBase = path.posix.normalize(base);
  const normalizedTarget = path.posix.normalize(target);
  if (!normalizedTarget.startsWith(`${normalizedBase}/`)) throw new Error(`Caminho remoto fora do projeto bloqueado: ${target}`);
  return normalizedTarget;
}
export function validateRelativeFile(file) {
  if (typeof file !== 'string' || !file || file.includes('\0') || path.posix.isAbsolute(file)) {
    throw new Error(`Caminho de arquivo inv\u00e1lido: ${file}`);
  }

  // `..` s\u00f3 \u00e9 traversal quando \u00e9 um segmento inteiro. Nomes do Next.js como
  // `[...category]` cont\u00eam dois pontos, mas s\u00e3o nomes literais v\u00e1lidos.
  const segments = file.replaceAll('\\', '/').split('/');
  if (segments.some((segment) => segment === '.' || segment === '..' || segment === '')) {
    throw new Error(`Caminho de arquivo inv\u00e1lido: ${file}`);
  }
  return file.replaceAll('\\', '/');
}
function filePath(release, file) {
  return assertInside(release, path.posix.join(release, validateRelativeFile(file)));
}
function isEnvFile(file) { return path.posix.basename(file).startsWith('.env'); }
function withoutEnv(manifest) {
  return Object.fromEntries(Object.entries(manifest).filter(([file]) => !isEnvFile(file)));
}
async function currentRelease(client, current, releases) {
  const resolved = (await exec(client, `if [ -L ${quote(current)} ]; then readlink -f ${quote(current)}; fi`)).stdout.trim();
  if (!resolved) return null;
  return assertInside(releases, resolved);
}
async function readManifest(client, release) {
  if (!release) return {};
  try { return JSON.parse((await exec(client, `cat ${quote(filePath(release, MANIFEST_FILE))}`)).stdout); } catch { return {}; }
}
function printDiff(diff, manifest) {
  for (const file of diff.modified) console.log(`M ${file.padEnd(36)} ${formatSize(manifest[file].size)}`);
  for (const file of diff.added) console.log(`A ${file.padEnd(36)} ${formatSize(manifest[file].size)}`);
  for (const file of diff.deleted) console.log(`D ${file}`);
  console.log(`\n${diff.modified.length} modificados, ${diff.added.length} novos, ${diff.deleted.length} removidos, ${diff.unchanged.length} inalterados`);
}
function formatSize(size) { return size < 1024 ? `${size} B` : size < 1024 ** 2 ? `${(size / 1024).toFixed(1)} KB` : `${(size / 1024 ** 2).toFixed(1)} MB`; }
function runtimeCommand(config) {
  if (config.runtime === 'pm2') {
    if (config.pm2.restartCommand) return config.pm2.restartCommand;
    const name = config.pm2.name ?? config.name;
    return `pm2 describe ${quote(name)} >/dev/null 2>&1 && pm2 restart ${quote(name)} || pm2 start ${quote(config.pm2.script)} --name ${quote(name)}`;
  }
  const compose = dockerComposeCommand(dockerIdentity(config));
  // `up` não oferece --no-cache. No modo force, o build precisa ocorrer
  // separadamente antes de subir os containers.
  const up = config.docker.force ? `${compose} build --no-cache && ${compose} up -d` : `${compose} up -d${config.docker.build === false ? '' : ' --build'}`;
  return config.docker.envFile ? `${dockerEnvSetup(dockerIdentity(config))} ${compose} config --quiet && ${up}` : up;
}
function restartCommand(config) {
  if (config.runtime === 'pm2') return runtimeCommand(config);
  const identity = dockerIdentity(config);
  const compose = dockerComposeCommand(identity);
  return identity.envFile ? `${dockerEnvSetup(identity)} ${compose} config --quiet && ${compose} restart` : `${compose} restart`;
}
function dockerIdentity(config) {
  if (config.runtime !== 'docker') return null;
  return {
    projectName: config.docker.projectName ?? config.name.replace(/[^a-zA-Z0-9_-]/g, '-'),
    composeFile: config.docker.composeFile ?? null,
    envFile: config.docker.envFile ?? null,
    requiredEnv: config.docker.requiredEnv ?? []
  };
}
function sameDockerIdentity(first, second) {
  return first?.projectName === second?.projectName
    && first?.composeFile === second?.composeFile
    && first?.envFile === second?.envFile
    && JSON.stringify(first?.requiredEnv ?? []) === JSON.stringify(second?.requiredEnv ?? []);
}
function dockerComposeCommand(identity) {
  return `docker compose${identity.envFile ? ` --env-file ${quote(identity.envFile)}` : ''} -p ${quote(identity.projectName)}${identity.composeFile ? ` -f ${quote(identity.composeFile)}` : ''}`;
}
function dockerEnvSetup(identity) {
  const required = identity.requiredEnv.map((name) => `test -n "\$${name}"`).join(' && ');
  return `set -a; . ${quote(identity.envFile)}; set +a;${required ? ` ${required} &&` : ''}`;
}
function dockerDownCommand(identity) {
  return `${identity.envFile ? `${dockerEnvSetup(identity)} ` : ''}${dockerComposeCommand(identity)} down --remove-orphans`;
}
function dockerStartCommand(identity) {
  const compose = dockerComposeCommand(identity);
  return identity.envFile ? `${dockerEnvSetup(identity)} ${compose} config --quiet && ${compose} up -d` : `${compose} up -d`;
}
async function validateDockerRelease(client, config, release) {
  if (config.runtime !== 'docker' || !config.docker.envFile) return;
  const identity = dockerIdentity(config);
  const releaseIdentity = {
    ...identity,
    composeFile: identity.composeFile ? filePath(release, identity.composeFile) : null
  };
  const compose = dockerComposeCommand(releaseIdentity);
  console.log('→ Validando variáveis e Docker Compose...');
  await exec(client, `cd ${quote(release)} && ${dockerEnvSetup(identity)} ${compose} config --quiet`);
}
async function readRuntimeState(client, base) {
  try {
    const state = JSON.parse((await exec(client, `cat ${quote(`${base}/${RUNTIME_STATE_FILE}`)}`)).stdout);
    if (state?.runtime === 'docker' && typeof state.docker?.projectName === 'string') {
      return {
        ...state,
        docker: {
          ...state.docker,
          composeFile: state.docker.composeFile ?? null,
          envFile: state.docker.envFile ?? null,
          requiredEnv: Array.isArray(state.docker.requiredEnv) ? state.docker.requiredEnv : []
        }
      };
    }
  } catch { /* Projetos existentes ainda não possuem estado; mantemos o comportamento legado. */ }
  return null;
}
async function writeRuntimeState(channel, base, config) {
  const docker = dockerIdentity(config);
  if (!docker) return;
  await write(channel, `${base}/${RUNTIME_STATE_FILE}`, JSON.stringify({ version: 1, runtime: 'docker', docker }, null, 2));
}
async function healthCheck(client, config, current) {
  if (!config.healthCheck) return;
  const timeout = Math.max(1, Number(config.healthCheck.timeoutSeconds ?? Math.ceil((config.healthCheck.timeout ?? 5000) / 1000)));
  const tries = Math.max(1, Number(config.healthCheck.retries ?? Math.ceil((config.healthCheck.timeout ?? 30000) / (config.healthCheck.interval ?? config.healthCheck.intervalMs ?? 2000))));
  const command = config.healthCheck.command ?? `curl -fsS --max-time ${timeout} ${quote(config.healthCheck.url)} >/dev/null`;
  let error;
  for (let i = 1; i <= tries; i++) { try { await exec(client, `cd ${quote(current)} && ${command}`); console.log(`✓ Health check OK (${i}/${tries})`); return; } catch (caught) { error = caught; if (i < tries) await sleep(Number(config.healthCheck.interval ?? config.healthCheck.intervalMs ?? 2000)); } }
  throw new Error(`Health check falhou: ${error.message}`);
}
async function uploadChanged(channel, client, config, release, files) {
  const localRoot = path.resolve(process.cwd(), config.localPath);
  const dirs = [...new Set(files.map((file) => path.posix.dirname(file)).filter((dir) => dir !== '.'))];
  if (dirs.length) await exec(client, `mkdir -p ${dirs.map((dir) => quote(filePath(release, dir))).join(' ')}`);
  const concurrency = config.uploadConcurrency;
  let index = 0;
  await Promise.all(Array.from({ length: Math.min(concurrency, files.length) }, async () => { while (index < files.length) { const file = files[index++]; await put(channel, path.join(localRoot, ...file.split('/')), filePath(release, file)); } }));
}
async function linkShared(client, config, projectPaths, includeEnv) {
  const commands = config.sharedFiles.filter((file) => !(includeEnv && isEnvFile(file))).map((file) => {
    const target = filePath(projectPaths.release, file);
    const shared = isEnvFile(file) && config.runtime === 'docker' && config.docker.envFile
      ? config.docker.envFile
      : filePath(projectPaths.shared, file);
    return `if [ -e ${quote(shared)} ]; then mkdir -p ${quote(path.posix.dirname(target))}; rm -rf ${quote(target)}; ln -s ${quote(shared)} ${quote(target)}; fi`;
  });
  // Cada bloco termina em `fi`; se houver mais de um, o ponto e vírgula evita
  // que o shell interprete `fi if` como uma única construção inválida.
  if (commands.length) await exec(client, commands.join('; '));
}
/**
 * Lê uma falha de permissão da cópia e devolve o nome de raiz que resolveria o
 * problema em `persistentPaths`, ou null quando o erro é outro.
 *
 * O caso é sempre o mesmo: um container gravou como root dentro de um bind mount
 * da release anterior, e o usuário do deploy não consegue nem entrar no
 * diretório. A mensagem crua do `cp` não diz o que fazer, e o caminho dela ainda
 * vem com o `./` do próprio comando no meio.
 */
export function persistentPathHint(message, previous) {
  if (!/permission denied/i.test(String(message ?? ''))) return null;
  const base = `${previous.replace(/[/]$/, '')}/`;
  for (const [, quoted] of String(message).matchAll(/'([^']+)'/g)) {
    const normalized = quoted.replaceAll('/./', '/');
    if (!normalized.startsWith(base)) continue;
    const [root] = normalized.slice(base.length).split('/').filter((part) => part && part !== '.');
    if (root) return root;
  }
  return null;
}
/**
 * Garante o arquivo de segredos fora das releases.
 *
 * A proposta da CLI é um comando só: não existe "crie isto à mão no servidor
 * primeiro". Se o arquivo não existe, ele é criado a partir do .env local; se já
 * existe, fica como está, porque a VPS é a fonte da verdade dele. Pedir o envio
 * explicitamente (--include-env) é o que autoriza sobrescrever.
 */
async function ensurePersistentEnv(channel, client, config, localRoot, overwrite) {
  const envFile = config.docker.envFile;
  const exists = (await exec(client, `test -f ${quote(envFile)} && printf yes || printf no`)).stdout.trim() === 'yes';
  if (exists && !overwrite) return;
  await exec(client, `mkdir -p ${quote(path.posix.dirname(envFile))}`);
  await put(channel, path.join(localRoot, '.env'), envFile);
  // Segredos legíveis por qualquer conta da máquina anulam o motivo de tirá-los
  // do repositório.
  await exec(client, `chmod 600 ${quote(envFile)}`);
  console.log(exists ? `✓ .env da VPS atualizado: ${envFile}` : `✓ .env criado na VPS a partir do local: ${envFile}`);
}
async function copyPreviousRelease(client, previous, release, persistentPaths) {
  try {
    if (!persistentPaths.length) {
      await exec(client, `cp -a ${quote(`${previous}/.`)} ${quote(release)}`);
      return;
    }
    const exclusions = persistentPaths.map((item) => `! -name ${quote(item)}`).join(' ');
    // `find` olha somente a raiz: os diretórios persistentes são pulados antes que
    // `cp -a` possa lê-los, portanto não entram sequer temporariamente na release.
    await exec(client, `cd ${quote(previous)} && find . -mindepth 1 -maxdepth 1 ${exclusions} -exec cp -a -- {} ${quote(release)} \\;`);
  } catch (error) {
    const hint = persistentPathHint(error.message, previous);
    if (!hint) throw error;
    const shared = `${previous.replace(/[/]releases[/][^/]+$/, '')}/shared/${hint}`;
    throw new Error([
      error.message,
      '',
      `A release anterior tem conteúdo em "${hint}" que o usuário do deploy não consegue ler.`,
      'Isso acontece quando um container grava ali como root, dentro de um bind mount.',
      '',
      `Acrescente "${hint}" em persistentPaths no deploy.config.json: a cópia passa a pular esse`,
      'diretório, e ele deixa de ser carregado de uma release para a outra.',
      'Se a aplicação precisa dele em tempo de execução, aponte-a para fora das releases,',
      `por exemplo ${shared}.`
    ].join('\n'));
  }
}
async function prune(client, config, projectPaths) {
  const protectedRelease = await currentRelease(client, projectPaths.current, projectPaths.releases);
  const output = (await exec(client, `find ${quote(projectPaths.releases)} -mindepth 1 -maxdepth 1 -type d -printf '%f\\n' | sort -r`)).stdout.trim().split(/\r?\n/).filter(Boolean);
  const remove = output.slice(config.keepReleases).map((id) => `${projectPaths.releases}/${id}`).filter((item) => item !== protectedRelease);
  if (remove.length) await exec(client, `rm -rf -- ${remove.map((item) => quote(assertInside(projectPaths.releases, item))).join(' ')}`);
}

export async function deploy(config, { dryRun = false, includeEnv = false } = {}) {
  const id = releaseId(); const projectPaths = paths(config, id); const localRoot = path.resolve(process.cwd(), config.localPath);
  console.log(`\nAutoDeploy V3: ${config.name}\n${config.user}@${config.host}:${config.remotePath}${dryRun ? ' | DRY RUN' : ''}\n`);
  console.log('→ Validando SSH...');
  const client = await connect(config);
  try {
    await exec(client, 'printf ok'); console.log('✓ SSH OK');
    // Com docker.envFile o arquivo de segredos mora fora das releases, e é a CLI
    // que o coloca lá a partir do .env local. Sem origem não há o que copiar, e
    // isso é melhor descobrir antes de escrever qualquer coisa no servidor.
    const persistentEnv = config.runtime === 'docker' && Boolean(config.docker.envFile);
    if (persistentEnv && !fs.existsSync(path.join(localRoot, '.env'))) {
      throw new Error(`docker.envFile está configurado (${config.docker.envFile}), mas não existe .env em ${localRoot} para enviar.`);
    }
    const previous = await currentRelease(client, projectPaths.current, projectPaths.releases);
    const previousRuntime = await readRuntimeState(client, projectPaths.base);
    const nextDocker = dockerIdentity(config);
    const legacyDocker = config.docker.previousProjectName ? {
      projectName: config.docker.previousProjectName,
      composeFile: config.docker.previousComposeFile ?? config.docker.composeFile ?? null,
      envFile: config.docker.previousEnvFile ?? null,
      requiredEnv: config.docker.previousRequiredEnv ?? []
    } : null;
    const previousDocker = previousRuntime?.docker ?? legacyDocker;
    const replaceDocker = Boolean(previous && previousDocker && !sameDockerIdentity(previousDocker, nextDocker));
    console.log('→ Gerando e comparando manifest...');
    // Com o .env persistente, enviar um .env dentro da release seria criar uma
    // segunda fonte da verdade para os mesmos segredos.
    const sendReleaseEnv = includeEnv && !persistentEnv;
    const scanIgnore = sendReleaseEnv ? config.ignore.filter((item) => !isEnvFile(item)) : config.ignore;
    const manifest = await createManifest(localRoot, scanIgnore);
    const priorManifest = await readManifest(client, previous);
    const diff = diffManifests(sendReleaseEnv ? priorManifest : withoutEnv(priorManifest), manifest);
    const changes = [...diff.added, ...diff.modified, ...diff.deleted];
    if (!changes.length && !replaceDocker) { console.log('✓ Nenhuma alteração encontrada.'); return; }
    console.log(`\nRelease atual: ${previous ? path.posix.basename(previous) : '(nenhuma)'}`); console.log(`Nova release: ${id}\n`); printDiff(diff, manifest);
    const uploadFiles = [...diff.added, ...diff.modified]; const uploadBytes = uploadFiles.reduce((total, file) => total + manifest[file].size, 0);
    console.log(`\nUpload estimado: ${uploadFiles.length} arquivos, ${formatSize(uploadBytes)}`);
    if (dryRun) { console.log('\nNenhuma alteração foi realizada.'); return; }
    await exec(client, `mkdir -p ${quote(projectPaths.releases)} ${quote(projectPaths.shared)} ${quote(projectPaths.release)}`);
    // Os diretórios persistentes nascem em shared/, do dono do deploy. Sem isso
    // quem cria é o container, como root, e a partir daí o dono do deploy não
    // consegue mais nem olhar o que tem dentro.
    if (config.persistentPaths.length) {
      await exec(client, `mkdir -p ${config.persistentPaths.map((item) => quote(`${projectPaths.shared}/${item}`)).join(' ')}`);
    }
    const channel = await sftp(client);
    if (persistentEnv) await ensurePersistentEnv(channel, client, config, localRoot, includeEnv);
    if (previous) await copyPreviousRelease(client, previous, projectPaths.release, config.persistentPaths);
    // A release nasce como cópia da anterior. Ao trocar o arquivo Compose,
    // removemos a cópia antiga para que a nova release contenha somente o Compose enviado.
    if (replaceDocker && previousDocker.composeFile && previousDocker.composeFile !== nextDocker?.composeFile) {
      await exec(client, `rm -f -- ${quote(filePath(projectPaths.release, previousDocker.composeFile))}`);
    }
    // Uma release anterior pode ter .env como symlink para shared/. Ao enviar
    // explicitamente um .env, remova apenas esse link na nova release para que
    // o SFTP nunca escreva acidentalmente no arquivo compartilhado.
    const envUploads = sendReleaseEnv ? uploadFiles.filter(isEnvFile) : [];
    if (envUploads.length) await exec(client, `rm -f -- ${envUploads.map((file) => quote(filePath(projectPaths.release, file))).join(' ')}`);
    console.log('→ Enviando arquivos...'); await uploadChanged(channel, client, config, projectPaths.release, uploadFiles);
    if (diff.deleted.length) await exec(client, `rm -f -- ${diff.deleted.map((file) => quote(filePath(projectPaths.release, file))).join(' ')}`);
    await write(channel, filePath(projectPaths.release, MANIFEST_FILE), JSON.stringify(manifest, null, 2));
    await linkShared(client, config, projectPaths, sendReleaseEnv); console.log(`✓ ${uploadFiles.length} arquivos enviados`);
    for (const command of config.afterUpload) { console.log(`→ Build: ${command}`); await exec(client, `cd ${quote(projectPaths.release)} && ${command}`); }
    await validateDockerRelease(client, config, projectPaths.release);
    if (replaceDocker) {
      console.log(`→ Removendo o stack Compose anterior (${previousDocker.projectName})...`);
      await exec(client, `cd ${quote(projectPaths.current)} && ${dockerDownCommand(previousDocker)}`);
    }
    console.log('→ Ativando release...'); await exec(client, `ln -sfnT ${quote(projectPaths.release)} ${quote(projectPaths.current)}`);
    try { console.log(`→ Reiniciando ${config.runtime}...`); await exec(client, `cd ${quote(projectPaths.current)} && ${runtimeCommand(config)}`); await healthCheck(client, config, projectPaths.current); }
    catch (error) {
      if (!previous) throw error;
      console.error(`✗ ${error.message}\n→ Executando rollback...`);
      await exec(client, `ln -sfnT ${quote(previous)} ${quote(projectPaths.current)}`);
      const rollbackCommand = replaceDocker ? dockerStartCommand(previousDocker) : runtimeCommand(config);
      await exec(client, `cd ${quote(projectPaths.current)} && ${rollbackCommand}`);
      await healthCheck(client, config, projectPaths.current);
      await exec(client, `rm -rf -- ${quote(assertInside(projectPaths.releases, projectPaths.release))}`);
      throw new Error('Deploy falhou e rollback foi concluído.');
    }
    if (nextDocker) await writeRuntimeState(channel, projectPaths.base, config);
    else await exec(client, `rm -f -- ${quote(`${projectPaths.base}/${RUNTIME_STATE_FILE}`)}`);
    // A release já está ativa e saudável aqui. Uma limpeza que falha — em geral
    // por não conseguir remover arquivos de root numa release antiga — é um aviso,
    // não um deploy falhado: apresentá-la como erro levaria você a desfazer um
    // deploy que deu certo.
    try { await prune(client, config, projectPaths); }
    catch (error) { console.warn(`⚠ Deploy concluído, mas a limpeza de releases antigas falhou: ${error.message}`); }
    console.log(`\nDeploy concluído: ${projectPaths.release}`);
  } finally { client.end(); }
}

export async function restart(config) {
  const projectPaths = paths(config, 'restart');
  console.log(`\nReiniciando ${config.name}\n${config.user}@${config.host}:${config.remotePath}\n`);
  const client = await connect(config);
  try {
    await exec(client, 'printf ok');
    const active = await currentRelease(client, projectPaths.current, projectPaths.releases);
    if (!active) throw new Error('Nenhuma release ativa encontrada para reiniciar.');
    await exec(client, `cd ${quote(projectPaths.current)} && ${restartCommand(config)}`);
    await healthCheck(client, config, projectPaths.current);
    console.log(`✓ ${config.runtime} reiniciado com sucesso.`);
  } finally { client.end(); }
}
