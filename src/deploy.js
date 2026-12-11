import fs from 'node:fs';
import path from 'node:path';
import { createManifest, MANIFEST_FILE } from './scanner.js';
import { diffManifests } from './diff.js';
import { connect, exec, put, sftp, write } from './ssh.js';
import * as ui from './ui.js';
import { quote, runtimeCommand, restartCommand, dockerIdentity, sameDockerIdentity, dockerComposeCommand, dockerEnvSetup, dockerDownCommand, dockerStartCommand, healthCheck } from './runtime.js';

const RUNTIME_STATE_FILE = '.autodeploy-runtime.json';

function releaseId() { return new Date().toISOString().replace(/[-:]/g, '').replace(/\..+/, '').replace('T', '-'); }
export function paths(config, id) { const base = config.remotePath; return { base, releases: `${base}/releases`, shared: `${base}/shared`, current: `${base}/current`, release: `${base}/releases/${id}` }; }
export function assertInside(base, target) {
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
export async function currentRelease(client, current, releases) {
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
async function validateDockerRelease(client, config, release) {
  if (config.runtime !== 'docker' || !config.docker.envFile) return;
  const identity = dockerIdentity(config);
  const releaseIdentity = {
    ...identity,
    composeFile: identity.composeFile ? filePath(release, identity.composeFile) : null
  };
  const compose = dockerComposeCommand(releaseIdentity);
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
async function uploadChanged(channel, client, config, release, files, sizes = {}) {
  const localRoot = path.resolve(process.cwd(), config.localPath);
  const dirs = [...new Set(files.map((file) => path.posix.dirname(file)).filter((dir) => dir !== '.'))];
  if (dirs.length) await exec(client, `mkdir -p ${dirs.map((dir) => quote(filePath(release, dir))).join(' ')}`);
  const totalBytes = files.reduce((sum, file) => sum + (sizes[file] ?? 0), 0);
  let index = 0; let doneFiles = 0; let doneBytes = 0;
  const started = Date.now();
  // Bytes medem melhor que arquivos: um bundle de 5 MB não vale o mesmo que um .md.
  const report = (file = '') => {
    const elapsed = (Date.now() - started) / 1000;
    const speed = elapsed > 0.5 ? ` · ${formatSize(doneBytes / elapsed)}/s` : '';
    const units = totalBytes ? [doneBytes, totalBytes] : [doneFiles, files.length];
    ui.progress(units[0], units[1], `${doneFiles}/${files.length} arquivos · ${formatSize(doneBytes)}/${formatSize(totalBytes)}${speed}${file ? ` · ${file}` : ''}`);
  };
  report();
  await Promise.all(Array.from({ length: Math.min(config.uploadConcurrency, files.length) }, async () => {
    while (index < files.length) {
      const file = files[index++];
      try { await put(channel, path.join(localRoot, ...file.split('/')), filePath(release, file)); }
      catch (error) { error.message = `Falha ao enviar "${file}": ${error.message}`; throw error; }
      doneFiles += 1; doneBytes += sizes[file] ?? 0;
      report(file);
    }
  }));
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
  ui.info(exists ? `  .env da VPS atualizado: ${envFile}` : `  .env criado na VPS a partir do local: ${envFile}`);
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
export async function prune(client, config, projectPaths) {
  const protectedRelease = await currentRelease(client, projectPaths.current, projectPaths.releases);
  const output = (await exec(client, `find ${quote(projectPaths.releases)} -mindepth 1 -maxdepth 1 -type d -printf '%f\\n' | sort -r`)).stdout.trim().split(/\r?\n/).filter(Boolean);
  const remove = output.slice(config.keepReleases).map((id) => `${projectPaths.releases}/${id}`).filter((item) => item !== protectedRelease);
  if (remove.length) await exec(client, `rm -rf -- ${remove.map((item) => quote(assertInside(projectPaths.releases, item))).join(' ')}`);
}

const LOCK_DIR = '.deploy.lock';
async function acquireLock(client, base) {
  await exec(client, `mkdir -p ${quote(base)}`);
  try { await exec(client, `mkdir ${quote(`${base}/${LOCK_DIR}`)}`); }
  catch {
    throw new Error(`Outro deploy está em andamento, ou um anterior foi interrompido (${base}/${LOCK_DIR}).\nSe tiver certeza de que não há deploy rodando, libere com: autodeploy unlock`);
  }
}
export async function unlock(config) {
  const client = await connect(config);
  try { await exec(client, `rmdir ${quote(`${config.remotePath}/${LOCK_DIR}`)} 2>/dev/null || true`); console.log('✓ Lock liberado.'); }
  finally { client.end(); }
}

export async function deploy(config, { dryRun = false, includeEnv = false, force = false } = {}) {
  const id = releaseId(); const projectPaths = paths(config, id); const localRoot = path.resolve(process.cwd(), config.localPath);
  const target = `${config.user}@${config.host}:${config.remotePath}`;
  ui.setContext({ target, release: dryRun ? undefined : id, timingKey: dryRun ? undefined : `${target}#deploy${force ? '-force' : ''}` });
  console.log(`\nAutoDeploy V3: ${config.name}\n${target}${dryRun ? ' | DRY RUN' : ''}${force ? ' | FORCE' : ''}\n`);
  if (force) console.log('--force: release completa a partir do código local; a release ativa não é usada como base' + (config.runtime === 'docker' ? ' e a imagem é reconstruída sem cache.\n' : '.\n'));
  let client; let locked = false; let releaseCreated = false; let activated = false;
  try {
    // Com docker.envFile o arquivo de segredos mora fora das releases, e é a CLI
    // que o coloca lá a partir do .env local. Sem origem não há o que copiar, e
    // isso é melhor descobrir antes de escrever qualquer coisa no servidor.
    const persistentEnv = config.runtime === 'docker' && Boolean(config.docker.envFile);
    if (persistentEnv && !fs.existsSync(path.join(localRoot, '.env'))) {
      throw new Error(`docker.envFile está configurado (${config.docker.envFile}), mas não existe .env em ${localRoot} para enviar.`);
    }
    const nextDocker = dockerIdentity(config);
    const remote = await ui.step('Conectando na VPS e lendo a release ativa', async () => {
      client = await connect(config);
      await exec(client, 'printf ok');
      const previous = await currentRelease(client, projectPaths.current, projectPaths.releases);
      const previousRuntime = await readRuntimeState(client, projectPaths.base);
      const legacyDocker = config.docker.previousProjectName ? {
        projectName: config.docker.previousProjectName,
        composeFile: config.docker.previousComposeFile ?? config.docker.composeFile ?? null,
        envFile: config.docker.previousEnvFile ?? null,
        requiredEnv: config.docker.previousRequiredEnv ?? []
      } : null;
      const previousDocker = previousRuntime?.docker ?? legacyDocker;
      return {
        previous, previousDocker,
        replaceDocker: Boolean(previous && previousDocker && !sameDockerIdentity(previousDocker, nextDocker)),
        priorManifest: await readManifest(client, previous)
      };
    });
    // --force ignora o que existe na VPS: nada de manifest anterior, nada de cópia da release ativa.
    const { previous, previousDocker, replaceDocker } = remote;
    const priorManifest = force ? {} : remote.priorManifest;
    // Com o .env persistente, enviar um .env dentro da release seria criar uma
    // segunda fonte da verdade para os mesmos segredos.
    const sendReleaseEnv = includeEnv && !persistentEnv;
    const builds = config.afterUpload;
    const validates = persistentEnv;
    ui.setTotal(dryRun ? 2 : 2 + 1 + (previous ? 1 : 0) + 1 + 1 + builds.length + (validates ? 1 : 0) + (replaceDocker ? 1 : 0) + 1 + (config.healthCheck ? 1 : 0) + 1);

    const { manifest, diff } = await ui.step('Comparando arquivos locais com a release ativa', async () => {
      const scanIgnore = sendReleaseEnv ? config.ignore.filter((item) => !isEnvFile(item)) : config.ignore;
      const manifest = await createManifest(localRoot, scanIgnore);
      return { manifest, diff: diffManifests(sendReleaseEnv ? priorManifest : withoutEnv(priorManifest), manifest) };
    });
    const changes = [...diff.added, ...diff.modified, ...diff.deleted];
    if (!changes.length && !replaceDocker && !force) { console.log('\n✓ Nenhuma alteração encontrada.'); return; }
    console.log(`\nRelease atual: ${previous ? path.posix.basename(previous) : '(nenhuma)'}`); console.log(`Nova release: ${id}\n`); printDiff(diff, manifest);
    const uploadFiles = [...diff.added, ...diff.modified]; const uploadBytes = uploadFiles.reduce((total, file) => total + manifest[file].size, 0);
    console.log(`\nUpload estimado: ${uploadFiles.length} arquivos, ${formatSize(uploadBytes)}\n`);
    if (dryRun) { console.log('Nenhuma alteração foi realizada.'); return; }

    let channel;
    await ui.step('Preparando a nova release (lock, pastas e .env)', async () => {
      await acquireLock(client, projectPaths.base); locked = true;
      await exec(client, `mkdir -p ${quote(projectPaths.releases)} ${quote(projectPaths.shared)} ${quote(projectPaths.release)}`); releaseCreated = true;
      // Os diretórios persistentes nascem em shared/, do dono do deploy. Sem isso
      // quem cria é o container, como root, e a partir daí o dono do deploy não
      // consegue mais nem olhar o que tem dentro.
      if (config.persistentPaths.length) {
        await exec(client, `mkdir -p ${config.persistentPaths.map((item) => quote(`${projectPaths.shared}/${item}`)).join(' ')}`);
      }
      channel = await sftp(client);
      if (persistentEnv) await ensurePersistentEnv(channel, client, config, localRoot, includeEnv);
    });
    if (previous && force) ui.skip('Copiar a release anterior', '--force: release começa vazia');
    else if (previous) {
      await ui.step(`Copiando a release anterior (${path.posix.basename(previous)})`, async () => {
        await copyPreviousRelease(client, previous, projectPaths.release, config.persistentPaths);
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
      });
    }
    await ui.step(`Enviando ${uploadFiles.length} arquivos (${formatSize(uploadBytes)})`, () => uploadChanged(
      channel, client, config, projectPaths.release, uploadFiles,
      Object.fromEntries(uploadFiles.map((file) => [file, manifest[file].size]))
    ));
    await ui.step('Finalizando a release (remoções, manifest, links)', async () => {
      if (diff.deleted.length) await exec(client, `rm -f -- ${diff.deleted.map((file) => quote(filePath(projectPaths.release, file))).join(' ')}`);
      await write(channel, filePath(projectPaths.release, MANIFEST_FILE), JSON.stringify(manifest, null, 2));
      await linkShared(client, config, projectPaths, sendReleaseEnv);
    });
    for (const command of builds) {
      await ui.step(`Build: ${command}`, () => exec(client, `cd ${quote(projectPaths.release)} && ${command}`, { onLine: ui.output }));
    }
    if (validates) await ui.step('Validando variáveis do .env e o Docker Compose', () => validateDockerRelease(client, config, projectPaths.release));
    if (replaceDocker) {
      await ui.step(`Removendo o stack Compose anterior (${previousDocker.projectName})`,
        () => exec(client, `cd ${quote(projectPaths.current)} && ${dockerDownCommand(previousDocker)}`, { onLine: ui.output }));
    }
    try {
      await ui.step(`Ativando a release e reiniciando (${config.runtime}${force && config.runtime === 'docker' ? ', build sem cache' : ''})`, async () => {
        await exec(client, `ln -sfnT ${quote(projectPaths.release)} ${quote(projectPaths.current)}`); activated = true;
        await exec(client, `cd ${quote(projectPaths.current)} && ${runtimeCommand(config, { noCache: force })}`, { onLine: ui.output });
      });
      if (config.healthCheck) {
        await ui.step('Aguardando o health check', async () => {
          await healthCheck(client, config, projectPaths.current, (attempt, tries, last) => {
            ui.detail(`tentativa ${attempt}/${tries}${last ? ` — última falha: ${String(last.message).split('\n')[0].slice(0, 80)}` : ''}`);
          });
        });
      }
    } catch (error) {
      if (!previous) throw error;
      ui.info(ui.c.red(`\n✗ ${error.step?.label ?? 'Falha'}: ${String(error.message).split('\n')[0]}`));
      ui.setTotal(ui.total() + 1);
      try {
        await ui.step('Rollback para a release anterior', async () => {
          await exec(client, `ln -sfnT ${quote(previous)} ${quote(projectPaths.current)}`);
          const rollbackCommand = replaceDocker ? dockerStartCommand(previousDocker) : runtimeCommand(config);
          await exec(client, `cd ${quote(projectPaths.current)} && ${rollbackCommand}`, { onLine: ui.output });
          await healthCheck(client, config, projectPaths.current);
          await exec(client, `rm -rf -- ${quote(assertInside(projectPaths.releases, projectPaths.release))}`);
        });
      } catch (rollbackError) { rollbackError.original = error; throw rollbackError; }
      error.rolledBack = path.posix.basename(previous);
      throw error;
    }
    await ui.step('Limpando releases antigas', async () => {
      if (nextDocker) await writeRuntimeState(channel, projectPaths.base, config);
      else await exec(client, `rm -f -- ${quote(`${projectPaths.base}/${RUNTIME_STATE_FILE}`)}`);
      // A release já está ativa e saudável aqui. Uma limpeza que falha — em geral
      // por não conseguir remover arquivos de root numa release antiga — é um aviso,
      // não um deploy falhado: apresentá-la como erro levaria você a desfazer um
      // deploy que deu certo.
      try { await prune(client, config, projectPaths); }
      catch (error) { ui.warn(`Deploy concluído, mas a limpeza de releases antigas falhou: ${error.message}`); }
    });
    const took = ui.finish();
    console.log(`\n${ui.c.green(`✓ Deploy concluído em ${ui.duration(took)}`)}: ${projectPaths.release}`);
  } catch (error) {
    // Falhou antes de ativar: a release meio montada não serve para nada e só ocupa disco.
    if (client && releaseCreated && !activated) {
      await exec(client, `rm -rf -- ${quote(assertInside(`${config.remotePath}/releases`, `${config.remotePath}/releases/${id}`))}`).catch(() => {});
      ui.info('→ Release incompleta removida; a versão ativa não foi tocada.');
    }
    throw error;
  } finally {
    if (client) {
      if (locked) await exec(client, `rmdir ${quote(`${config.remotePath}/${LOCK_DIR}`)}`).catch(() => {});
      client.end();
    }
  }
}

export async function restart(config) {
  const projectPaths = paths(config, 'restart');
  const target = `${config.user}@${config.host}:${config.remotePath}`;
  ui.setContext({ target, timingKey: `${target}#restart` });
  console.log(`\nReiniciando ${config.name}\n${target}\n`);
  ui.setTotal(config.healthCheck ? 3 : 2);
  let client;
  try {
    const active = await ui.step('Conectando na VPS', async () => {
      client = await connect(config);
      const active = await currentRelease(client, projectPaths.current, projectPaths.releases);
      if (!active) throw new Error('Nenhuma release ativa encontrada para reiniciar.');
      return active;
    });
    ui.setContext({ release: path.posix.basename(active) });
    await ui.step(`Reiniciando (${config.runtime})`, () => exec(client, `cd ${quote(projectPaths.current)} && ${restartCommand(config)}`, { onLine: ui.output }));
    if (config.healthCheck) {
      await ui.step('Aguardando o health check', () => healthCheck(client, config, projectPaths.current,
        (attempt, tries) => ui.detail(`tentativa ${attempt}/${tries}`)));
    }
    const took = ui.finish();
    console.log(`\n${ui.c.green(`✓ ${config.runtime} reiniciado com sucesso em ${ui.duration(took)}.`)}`);
  } finally { client?.end(); }
}
