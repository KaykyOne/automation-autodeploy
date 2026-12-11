import test from 'node:test';
import assert from 'node:assert/strict';
import { bar, duration, fit, stepKey } from '../src/ui.js';

test('duração legível em segundos e minutos', () => {
  assert.equal(duration(4200), '4.2s');
  assert.equal(duration(38000), '38s');
  assert.equal(duration(125000), '2m05s');
});

test('chave da etapa ignora contagens e ids que mudam a cada deploy', () => {
  assert.equal(stepKey('Enviando 32 arquivos (207.9 KB)'), 'Enviando # arquivos');
  assert.equal(stepKey('Enviando 3 arquivos (1.0 KB)'), 'Enviando # arquivos');
  assert.equal(stepKey('Copiando a release anterior (20261102-213521)'), 'Copiando a release anterior');
});

test('fit corta pela largura visível sem contar códigos de cor', () => {
  const colored = '\x1b[36mabcdef\x1b[0mghij';
  assert.equal(fit(colored, 20), colored);
  const cut = fit(colored, 5).replace(/\x1b\[[0-9;]*m/g, '');
  assert.equal(cut, 'abcd…');
});

test('barra respeita os limites', () => {
  assert.equal(bar(0.5, 4), '██░░');
  assert.equal(bar(2, 4), '████');
  assert.equal(bar(-1, 4), '░░░░');
});
