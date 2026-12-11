import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { composeHints, detectName, detectComposeFile, inferPersistentPaths, slugify } from './detect.js';

const DEFAULT_IGNORE = [
  'node_modules',
  '.git',
  '.env',
  '.env.*',
  'deploy.config.json',
  'AUTODEPLOY.md',
  '.autodeploy-last.log',
  '.autodeploy-manifest.json'
];

const BLOCKED_REMOTE_PATHS = new Set([
  '/', '/var', '/var/www', '/home', '/root', '/etc', '/usr', '/opt', '/srv', '/tmp'
]);

function validateRemotePath(remotePath) {
  if (typeof remotePath !== 'string' || !remotePath.startsWith('/')) {
    throw new Error('remotePath deve ser um caminho absoluto, ex: /var/www/meu-projeto.');
  }

  const normalized = path.posix.normalize(remotePath);

  if (normalized !== remotePath.replace(/\/$/, '')) {
    throw new Error('remotePath contém segmentos inválidos ou ambíguos.');
  }

  if (BLOCKED_REMOTE_PATHS.has(normalized) || normalized.length < 10) {
    throw new Error(`remotePath perigoso demais: ${remotePath}`);
  }
}

function validateIdentity(value, field) {
  if (typeof value !== 'string' || !value.trim() || value.startsWith('-')) {
    throw new Error(`${field} inválido.`);
  }
}

function validatePersistentPath(value) {
  if (typeof value !== 'string' || !value || path.posix.isAbsolute(value)) {
    throw new Error('persistentPaths deve conter somente nomes relativos na raiz da release.');
  }
  const normalized = value.replaceAll('\\', '/').replace(/^\.\//, '').replace(/\/$/, '');
  if (!normalized || normalized === '.' || normalized.includes('/') || normalized.split('/').some((part) => part === '.' || part === '..' || !part)) {
    throw new Error(`persistentPaths contém nome inválido: ${value}`);
  }
  return normalized;
}

function validateDockerEnvFile(value, remotePath) {
  if (typeof value !== 'string' || !value.startsWith('/')) {
    throw new Error('docker.envFile deve ser um caminho absoluto dentro de remotePath.');
  }
  const normalized = path.posix.normalize(value);
  if (normalized !== value || !normalized.startsWith(`${remotePath}/`)) {
    throw new Error('docker.envFile deve permanecer dentro de remotePath e não pode conter traversal.');
  }
  return normalized;
}

function validateRequiredEnv(value) {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.some((name) => typeof name !== 'string' || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(name))) {
    throw new Error('docker.requiredEnv deve ser uma lista de nomes de variáveis válidos.');
  }
  return [...new Set(value)];
}


const KNOWN_KEYS = [
  'name', 'server', 'host', 'user', 'port', 'privateKey', 'localPath', 'remotePath', 'runtime', 'ignore',
  'respectGitignore', 'commands', 'afterUpload', 'pm2', 'docker', 'health', 'healthCheck', 'releases',
  'keepReleases', 'sharedFiles', 'persistentPaths', 'envPolicy', 'uploadConcurrency'
];
const KNOWN_DOCKER_KEYS = [
  'projectName', 'composeFile', 'envFile', 'requiredEnv', 'build', 'force',
  'previousProjectName', 'previousComposeFile', 'previousEnvFile', 'previousRequiredEnv'
];

function distance(a, b) {
  const row = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    let previous = row[0]; row[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const current = row[j];
      row[j] = Math.min(row[j] + 1, row[j - 1] + 1, previous + (a[i - 1] === b[j - 1] ? 0 : 1));
      previous = current;
    }
  }
  return row[b.length];
}

/** Chaves desconhecidas não derrubam o deploy, mas um typo deixa de passar em silêncio. */
export function unknownKeyWarnings(config) {
  const warnings = [];
  const check = (object, known, prefix) => {
    for (const key of Object.keys(object ?? {})) {
      if (known.includes(key)) continue;
      const guess = known.find((candidate) => distance(candidate.toLowerCase(), key.toLowerCase()) <= 2);
      warnings.push(`Chave desconhecida "${prefix}${key}"${guess ? ` — quis dizer "${prefix}${guess}"?` : ''}`);
    }
  };
  check(config, KNOWN_KEYS, '');
  check(config.docker, KNOWN_DOCKER_KEYS, 'docker.');
  return warnings;
}

export const SERVERS_FILE = path.join(os.homedir(), '.autodeploy', 'servers.json');

export function readServers() {
  try { return JSON.parse(fs.readFileSync(SERVERS_FILE, 'utf8')); } catch { return {}; }
}

export function saveServer(name, server) {
  const servers = readServers();
  servers[name] = server;
  fs.mkdirSync(path.dirname(SERVERS_FILE), { recursive: true });
  fs.writeFileSync(SERVERS_FILE, JSON.stringify(servers, null, 2), { mode: 0o600 });
}

function applyServerProfile(config) {
  if (!config.server) return config;
  const profile = readServers()[config.server];
  if (!profile) {
    throw new Error(`Servidor "${config.server}" não encontrado em ${SERVERS_FILE}. Cadastre com: autodeploy server add ${config.server}`);
  }
  // Valores do projeto vencem os do perfil.
  return { ...profile, ...config };
}

function readGitignorePatterns(root) {
  try {
    return fs.readFileSync(path.join(root, '.gitignore'), 'utf8').split(/\r?\n/)
      .map((line) => line.trim()).filter((line) => line && !line.startsWith('#') && !line.startsWith('!'));
  } catch { return []; }
}

export function loadConfig(cwd) {
  const configPath = path.join(cwd, 'deploy.config.json');

  if (!fs.existsSync(configPath)) {
    throw new Error('deploy.config.json não encontrado na pasta atual.');
  }

  let raw;
  try { raw = JSON.parse(fs.readFileSync(configPath, 'utf8')); } catch (error) {
    throw new Error(`deploy.config.json inválido: ${error.message}`);
  }
  const warnings = unknownKeyWarnings(raw);
  const config = applyServerProfile(raw);
  config.name ??= detectName(cwd);
  config.remotePath ??= `/opt/apps/${slugify(config.name)}`;
  const required = ['host', 'user', 'runtime'];

  for (const key of required) {
    if (!config[key]) throw new Error(`Campo obrigatório ausente: ${key}`);
  }

  if (!['pm2', 'docker'].includes(config.runtime)) {
    throw new Error('runtime deve ser "pm2" ou "docker".');
  }

  validateIdentity(config.host, 'host');
  validateIdentity(config.user, 'user');
  validateRemotePath(config.remotePath);

  if (config.runtime === 'pm2' && !config.pm2?.script && !config.pm2?.restartCommand) {
    throw new Error('Para PM2, defina pm2.script ou pm2.restartCommand.');
  }

  if (config.runtime === 'docker' && config.docker?.force !== undefined && typeof config.docker.force !== 'boolean') {
    throw new Error('docker.force deve ser true ou false.');
  }

  const remotePath = config.remotePath.replace(/\/$/, '');
  const docker = config.docker ?? {};
  const localRoot = path.resolve(cwd, config.localPath ?? '.');
  const notes = [];

  // Valores "auto"/true: deduzidos do Compose local, para não repetir no JSON o que o Compose já diz.
  const composeFile = docker.composeFile ?? (config.runtime === 'docker' ? detectComposeFile(localRoot) : null);
  let hints = { requiredEnv: [], bindDirs: [] };
  if (config.runtime === 'docker' && composeFile && (docker.requiredEnv === 'auto' || config.persistentPaths === 'auto')) {
    try { hints = composeHints(fs.readFileSync(path.join(localRoot, composeFile), 'utf8')); } catch { /* compose ausente: o docker compose acusa depois */ }
  }
  const envFileValue = docker.envFile === true ? `${remotePath}/.env` : docker.envFile;
  const dockerEnvFile = envFileValue === undefined || envFileValue === false ? undefined : validateDockerEnvFile(envFileValue, remotePath);
  const requiredEnv = validateRequiredEnv(docker.requiredEnv === 'auto' ? hints.requiredEnv : docker.requiredEnv);
  if (docker.requiredEnv === 'auto') notes.push(`docker.requiredEnv (auto): ${requiredEnv.join(', ') || '(nenhuma)'}`);
  if (config.persistentPaths !== undefined && config.persistentPaths !== 'auto' && !Array.isArray(config.persistentPaths)) {
    throw new Error('persistentPaths deve ser uma lista de nomes de diretórios (ou "auto").');
  }
  const declaredPersistent = config.persistentPaths === 'auto' ? inferPersistentPaths(localRoot, hints.bindDirs) : (config.persistentPaths ?? []);
  if (config.persistentPaths === 'auto') notes.push(`persistentPaths (auto): ${declaredPersistent.join(', ') || '(nenhum)'}`);
  const persistentPaths = [...new Set(declaredPersistent.map(validatePersistentPath))];

  const envPolicy = config.envPolicy ?? 'ask';
  if (!['ask', 'never', 'overwrite'].includes(envPolicy)) {
    throw new Error('envPolicy deve ser "ask", "never" ou "overwrite".');
  }

  const healthCheck = config.healthCheck ?? config.health ?? null;
  if (healthCheck && !healthCheck.url && !healthCheck.command) {
    throw new Error('healthCheck precisa de url ou command.');
  }

  return {
    name: config.name ?? 'app',
    host: config.host,
    user: config.user,
    port: Number(config.port ?? 22),
    localPath: config.localPath ?? '.',
    remotePath,
    runtime: config.runtime,
    ignore: [...new Set([
      ...DEFAULT_IGNORE, ...persistentPaths, ...(config.ignore ?? []),
      ...(config.respectGitignore ? readGitignorePatterns(localRoot) : [])
    ])],
    // V3 aceita commands.build; afterUpload continua funcionando para configs V2.
    afterUpload: config.commands?.build ?? config.afterUpload ?? [],
    pm2: config.pm2 ?? {},
    docker: { ...docker, ...(dockerEnvFile === undefined ? {} : { envFile: dockerEnvFile }), requiredEnv },
    healthCheck,
    keepReleases: Math.max(2, Number(config.releases?.keep ?? config.keepReleases ?? 5)),
    sharedFiles: config.sharedFiles ?? ['.env'],
    persistentPaths,
    envPolicy,
    warnings,
    notes,
    privateKey: config.privateKey,
    uploadConcurrency: Math.min(5, Math.max(1, Number(config.uploadConcurrency ?? 4)))
  };
}
