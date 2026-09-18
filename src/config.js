import fs from 'node:fs';
import path from 'node:path';

const DEFAULT_IGNORE = [
  'node_modules',
  '.git',
  '.env',
  '.env.*',
  'deploy.config.json',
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

export function loadConfig(cwd) {
  const configPath = path.join(cwd, 'deploy.config.json');

  if (!fs.existsSync(configPath)) {
    throw new Error('deploy.config.json não encontrado na pasta atual.');
  }

  const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  const required = ['host', 'user', 'remotePath', 'runtime'];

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
    remotePath: config.remotePath.replace(/\/$/, ''),
    runtime: config.runtime,
    ignore: [...new Set([...DEFAULT_IGNORE, ...(config.ignore ?? [])])],
    // V3 aceita commands.build; afterUpload continua funcionando para configs V2.
    afterUpload: config.commands?.build ?? config.afterUpload ?? [],
    pm2: config.pm2 ?? {},
    docker: config.docker ?? {},
    healthCheck,
    keepReleases: Math.max(2, Number(config.releases?.keep ?? config.keepReleases ?? 5)),
    sharedFiles: config.sharedFiles ?? ['.env'],
    privateKey: config.privateKey,
    uploadConcurrency: Math.min(5, Math.max(1, Number(config.uploadConcurrency ?? 4)))
  };
}
