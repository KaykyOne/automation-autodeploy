import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const MANIFEST_FILE = '.autodeploy-manifest.json';

function globToRegExp(pattern) {
  return new RegExp(`^${pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replaceAll('**', '.*').replaceAll('*', '[^/]*')}$`);
}

function ignored(relativePath, patterns) {
  const parts = relativePath.split('/');
  return patterns.some((pattern) => {
    const normalized = pattern.replaceAll('\\', '/').replace(/^\.\//, '').replace(/\/$/, '');
    const regex = globToRegExp(normalized);
    return regex.test(relativePath) || parts.some((part) => regex.test(part));
  });
}

export function hashFile(file) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const stream = fs.createReadStream(file);
    stream.on('error', reject);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('end', () => resolve(hash.digest('hex')));
  });
}

export async function createManifest(root, ignore = []) {
  const manifest = {};
  const excluded = [...new Set([...ignore, MANIFEST_FILE])];

  async function visit(directory) {
    const entries = await fs.promises.readdir(directory, { withFileTypes: true });
    for (const entry of entries) {
      const absolute = path.join(directory, entry.name);
      const relative = path.relative(root, absolute).split(path.sep).join('/');
      if (ignored(relative, excluded)) continue;
      if (entry.isDirectory()) await visit(absolute);
      else if (entry.isFile()) {
        const stat = await fs.promises.stat(absolute);
        manifest[relative] = { hash: await hashFile(absolute), size: stat.size };
      }
    }
  }

  await visit(root);
  return manifest;
}
