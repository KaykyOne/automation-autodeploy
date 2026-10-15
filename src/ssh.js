import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Client } from 'ssh2';

export function expandHome(file) {
  if (!file) return file;
  return file === '~' ? os.homedir() : file.startsWith('~/') || file.startsWith('~\\')
    ? path.join(os.homedir(), file.slice(2)) : file;
}

export function resolvePrivateKey(config) {
  const candidates = config.privateKey ? [config.privateKey] : ['~/.ssh/id_ed25519', '~/.ssh/id_rsa'];
  for (const candidate of candidates) {
    const file = expandHome(candidate);
    if (fs.existsSync(file)) return fs.readFileSync(file);
  }
  throw new Error('Chave SSH n\u00e3o encontrada. Configure privateKey ou crie ~/.ssh/id_ed25519 / id_rsa.');
}

export async function connect(config) {
  const client = new Client();
  await new Promise((resolve, reject) => client.once('ready', resolve).once('error', reject).connect({
    host: config.host, port: config.port, username: config.user, privateKey: resolvePrivateKey(config), readyTimeout: 15000
  }));
  return client;
}

export function exec(client, command) {
  return new Promise((resolve, reject) => client.exec(command, (error, stream) => {
    if (error) return reject(error);
    let stdout = ''; let stderr = '';
    stream.on('data', (chunk) => { stdout += chunk; });
    stream.stderr.on('data', (chunk) => { stderr += chunk; });
    stream.on('close', (code) => code === 0 ? resolve({ stdout, stderr }) : reject(new Error(stderr.trim() || stdout.trim() || `Comando remoto terminou com c\u00f3digo ${code}`)));
  }));
}

export function sftp(client) {
  return new Promise((resolve, reject) => client.sftp((error, channel) => error ? reject(error) : resolve(channel)));
}

export function put(sftpChannel, local, remote) {
  return new Promise((resolve, reject) => sftpChannel.fastPut(local, remote, (error) => error ? reject(error) : resolve()));
}

export function write(sftpChannel, remote, content) {
  return new Promise((resolve, reject) => {
    const stream = sftpChannel.createWriteStream(remote);
    stream.once('error', reject).once('close', resolve).end(content);
  });
}

/** Executa e repassa a saída em tempo real (logs -f). Termina quando o comando termina. */
export function stream(client, command) {
  return new Promise((resolve, reject) => client.exec(command, (error, channel) => {
    if (error) return reject(error);
    channel.on('data', (chunk) => process.stdout.write(chunk));
    channel.stderr.on('data', (chunk) => process.stderr.write(chunk));
    channel.on('close', (code) => code === 0 ? resolve() : reject(new Error(`Comando remoto terminou com código ${code}`)));
  }));
}
