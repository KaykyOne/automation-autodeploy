import assert from 'node:assert/strict';
import test from 'node:test';
import { persistentPathHint } from '../src/deploy.js';

const previous = '/opt/apps/99-scrapper/releases/20260918-195301';

test('aponta o diretório de raiz quando o cp não consegue ler a release anterior', () => {
  // O `./` no meio do caminho vem do próprio `cp -a <previous>/. <release>`.
  const message = `cp: cannot access '${previous}/./data/search-browser-profile': Permission denied`;
  assert.equal(persistentPathHint(message, previous), 'data');
});

test('funciona também sem o ./ no caminho', () => {
  const message = `cp: cannot stat '${previous}/uploads/cliente/2026': Permission denied`;
  assert.equal(persistentPathHint(message, previous), 'uploads');
});

test('tolera a barra final no caminho da release anterior', () => {
  const message = `cp: cannot access '${previous}/./data/x': Permission denied`;
  assert.equal(persistentPathHint(`${message}`, `${previous}/`), 'data');
});

test('ignora falha de permissão fora da release anterior', () => {
  const message = "cp: cannot create directory '/opt/outro/app': Permission denied";
  assert.equal(persistentPathHint(message, previous), null);
});

test('não sugere nada para erro que não é de permissão', () => {
  assert.equal(
    persistentPathHint(`cp: cannot stat '${previous}/./data/x': No such file or directory`, previous),
    null
  );
  assert.equal(persistentPathHint('', previous), null);
  assert.equal(persistentPathHint(undefined, previous), null);
});

test('não confunde o próprio diretório da release com um filho', () => {
  const message = `cp: cannot access '${previous}': Permission denied`;
  assert.equal(persistentPathHint(message, previous), null);
});
