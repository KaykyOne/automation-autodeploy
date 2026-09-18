import path from 'node:path';
import { createManifest, MANIFEST_FILE } from './scanner.js';
import { diffManifests } from './diff.js';
import { connect, exec, put, sftp, write } from './ssh.js';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const quote = (value) => `'${String(value).replaceAll("'", "'\\''")}'`;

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
  const project = config.docker.projectName ?? config.name.replace(/[^a-zA-Z0-9_-]/g, '-');
  const compose = `docker compose -p ${quote(project)}${config.docker.composeFile ? ` -f ${quote(config.docker.composeFile)}` : ''}`;
  // `up` não oferece --no-cache. No modo force, o build precisa ocorrer
  // separadamente antes de subir os containers.
  if (config.docker.force) return `${compose} build --no-cache && ${compose} up -d`;
  return `${compose} up -d${config.docker.build === false ? '' : ' --build'}`;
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
  const commands = config.sharedFiles.filter((file) => !(includeEnv && isEnvFile(file))).map((file) => { const target = filePath(projectPaths.release, file); const shared = filePath(projectPaths.shared, file); return `if [ -e ${quote(shared)} ]; then mkdir -p ${quote(path.posix.dirname(target))}; rm -rf ${quote(target)}; ln -s ${quote(shared)} ${quote(target)}; fi`; });
  // Cada bloco termina em `fi`; se houver mais de um, o ponto e vírgula evita
  // que o shell interprete `fi if` como uma única construção inválida.
  if (commands.length) await exec(client, commands.join('; '));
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
    const previous = await currentRelease(client, projectPaths.current, projectPaths.releases);
    console.log('→ Gerando e comparando manifest...');
    const scanIgnore = includeEnv ? config.ignore.filter((item) => !isEnvFile(item)) : config.ignore;
    const manifest = await createManifest(localRoot, scanIgnore);
    const priorManifest = await readManifest(client, previous);
    const diff = diffManifests(includeEnv ? priorManifest : withoutEnv(priorManifest), manifest);
    const changes = [...diff.added, ...diff.modified, ...diff.deleted];
    if (!changes.length) { console.log('✓ Nenhuma alteração encontrada.'); return; }
    console.log(`\nRelease atual: ${previous ? path.posix.basename(previous) : '(nenhuma)'}`); console.log(`Nova release: ${id}\n`); printDiff(diff, manifest);
    const uploadFiles = [...diff.added, ...diff.modified]; const uploadBytes = uploadFiles.reduce((total, file) => total + manifest[file].size, 0);
    console.log(`\nUpload estimado: ${uploadFiles.length} arquivos, ${formatSize(uploadBytes)}`);
    if (dryRun) { console.log('\nNenhuma alteração foi realizada.'); return; }
    await exec(client, `mkdir -p ${quote(projectPaths.releases)} ${quote(projectPaths.shared)} ${quote(projectPaths.release)}`);
    if (previous) await exec(client, `cp -a ${quote(`${previous}/.`)} ${quote(projectPaths.release)}`);
    // Uma release anterior pode ter .env como symlink para shared/. Ao enviar
    // explicitamente um .env, remova apenas esse link na nova release para que
    // o SFTP nunca escreva acidentalmente no arquivo compartilhado.
    const envUploads = includeEnv ? uploadFiles.filter(isEnvFile) : [];
    if (envUploads.length) await exec(client, `rm -f -- ${envUploads.map((file) => quote(filePath(projectPaths.release, file))).join(' ')}`);
    const channel = await sftp(client);
    console.log('→ Enviando arquivos...'); await uploadChanged(channel, client, config, projectPaths.release, uploadFiles);
    if (diff.deleted.length) await exec(client, `rm -f -- ${diff.deleted.map((file) => quote(filePath(projectPaths.release, file))).join(' ')}`);
    await write(channel, filePath(projectPaths.release, MANIFEST_FILE), JSON.stringify(manifest, null, 2));
    await linkShared(client, config, projectPaths, includeEnv); console.log(`✓ ${uploadFiles.length} arquivos enviados`);
    for (const command of config.afterUpload) { console.log(`→ Build: ${command}`); await exec(client, `cd ${quote(projectPaths.release)} && ${command}`); }
    console.log('→ Ativando release...'); await exec(client, `ln -sfnT ${quote(projectPaths.release)} ${quote(projectPaths.current)}`);
    try { console.log(`→ Reiniciando ${config.runtime}...`); await exec(client, `cd ${quote(projectPaths.current)} && ${runtimeCommand(config)}`); await healthCheck(client, config, projectPaths.current); }
    catch (error) { if (!previous) throw error; console.error(`✗ ${error.message}\n→ Executando rollback...`); await exec(client, `ln -sfnT ${quote(previous)} ${quote(projectPaths.current)}`); await exec(client, `cd ${quote(projectPaths.current)} && ${runtimeCommand(config)}`); await healthCheck(client, config, projectPaths.current); await exec(client, `rm -rf -- ${quote(assertInside(projectPaths.releases, projectPaths.release))}`); throw new Error('Deploy falhou e rollback foi concluído.'); }
    await prune(client, config, projectPaths); console.log(`\nDeploy concluído: ${projectPaths.release}`);
  } finally { client.end(); }
}
