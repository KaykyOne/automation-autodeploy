import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const LOG_FILE = '.autodeploy-last.log';

const tty = Boolean(process.stdout.isTTY);
const color = tty && !process.env.NO_COLOR;
const paint = (code) => (text) => (color ? `\x1b[${code}m${text}\x1b[0m` : String(text));
export const c = { green: paint(32), red: paint(31), yellow: paint(33), dim: paint(2), bold: paint(1), cyan: paint(36) };

const TIMINGS_FILE = path.join(os.homedir(), '.autodeploy', 'timings.json');
const SPINNER = '⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏';
const STALE_AFTER = 20000;

const state = {
  total: null, count: 0, done: 0, active: null, startedAt: Date.now(), lines: [], context: {},
  lastPct: -1, drawn: 0, frame: 0, ticker: null, heartbeat: null, timings: {}, estimates: undefined
};

/** Duração legível: 4.2s, 38s, 2m05s. */
export function duration(ms) {
  if (ms < 10000) return `${(ms / 1000).toFixed(1)}s`;
  const total = Math.round(ms / 1000);
  return total < 60 ? `${total}s` : `${Math.floor(total / 60)}m${String(total % 60).padStart(2, '0')}s`;
}
const seconds = duration;
const clock = () => new Date().toLocaleTimeString('pt-BR');
const visible = (text) => String(text).replace(/\x1b\[[0-9;]*m/g, '');

/** Corta texto com cores ANSI pela largura visível, sem quebrar os códigos. */
export function fit(text, width) {
  if (visible(text).length <= width) return text;
  let out = ''; let shown = 0;
  for (let i = 0; i < text.length;) {
    const escape = text.slice(i).match(/^\x1b\[[0-9;]*m/);
    if (escape) { out += escape[0]; i += escape[0].length; continue; }
    if (shown >= width - 1) break;
    out += text[i]; shown += 1; i += 1;
  }
  return `${out}…${color ? '\x1b[0m' : ''}`;
}
export function bar(fraction, width = 24) {
  const filled = Math.round(Math.min(1, Math.max(0, fraction)) * width);
  return `${'█'.repeat(filled)}${'░'.repeat(width - filled)}`;
}

/**
 * Chave estável de uma etapa para comparar com deploys anteriores: números e o
 * trecho entre parênteses (contagem de arquivos, id da release) mudam a cada vez.
 */
export function stepKey(label) { return label.replace(/\s*\(.*\)\s*$/, '').replace(/\d+/g, '#').trim(); }

function loadEstimates() {
  if (state.estimates !== undefined) return state.estimates;
  state.estimates = null;
  try {
    const all = JSON.parse(fs.readFileSync(TIMINGS_FILE, 'utf8'));
    if (state.context.timingKey && all[state.context.timingKey]) state.estimates = all[state.context.timingKey];
  } catch { /* primeiro deploy: sem histórico */ }
  return state.estimates;
}
function saveTimings() {
  if (!state.context.timingKey) return;
  try {
    let all = {};
    try { all = JSON.parse(fs.readFileSync(TIMINGS_FILE, 'utf8')); } catch { /* arquivo novo */ }
    all[state.context.timingKey] = { steps: state.timings, total: Date.now() - state.startedAt, at: new Date().toISOString() };
    fs.mkdirSync(path.dirname(TIMINGS_FILE), { recursive: true });
    fs.writeFileSync(TIMINGS_FILE, JSON.stringify(all, null, 2));
  } catch { /* estimativa é conveniência, nunca motivo de falha */ }
}

/** Fração concluída da etapa atual: pela sub-barra, ou pelo tempo que ela levou da última vez. */
function activeFraction(now = Date.now()) {
  const active = state.active;
  if (!active) return 0;
  if (active.sub?.total) return Math.min(1, active.sub.done / active.sub.total);
  const previous = loadEstimates()?.steps?.[stepKey(active.label)];
  return previous ? Math.min(0.95, (now - active.start) / previous) : 0;
}
/** Tempo restante estimado a partir do último deploy bem-sucedido deste projeto. */
function remaining(now = Date.now()) {
  const estimates = loadEstimates();
  if (!estimates?.steps) return null;
  const pending = Object.entries(estimates.steps).filter(([key]) => !(key in state.timings));
  let left = 0;
  for (const [key, ms] of pending) {
    left += state.active && stepKey(state.active.label) === key ? Math.max(0, ms - (now - state.active.start)) : ms;
  }
  return left;
}

function erase() {
  if (!tty || !state.drawn) return '';
  let out = '\r\x1b[K';
  for (let i = 1; i < state.drawn; i++) out += '\x1b[1A\r\x1b[K';
  state.drawn = 0;
  return out;
}
function clearLine() { if (tty) process.stdout.write(erase()); }

/** Desenha o bloco ao vivo: barra geral em cima, etapa atual embaixo. */
function render() {
  if (!tty) return;
  const active = state.active;
  if (!active) { clearLine(); return; }
  const now = Date.now();
  const width = Math.max(40, (process.stdout.columns ?? 100) - 1);
  const total = state.total ?? Math.max(state.count, 1);
  const overall = Math.min(1, (state.done + activeFraction(now)) / total);
  const left = remaining(now);
  const head = [
    `${c.bold('Progresso')} ${c.cyan(bar(overall, 20))} ${String(Math.floor(overall * 100)).padStart(3)}%`,
    `etapa ${active.n}/${state.total ?? '?'}`,
    `${duration(now - state.startedAt)} decorridos`,
    left !== null ? `~${duration(left)} restantes` : c.dim('sem histórico para estimar')
  ].join(c.dim(' · '));

  const spin = c.cyan(SPINNER[state.frame++ % SPINNER.length]);
  const parts = [`${spin} ${active.label} ${c.dim(duration(now - active.start))}`];
  if (active.sub?.total) parts.push(`${c.cyan(bar(active.sub.done / active.sub.total, 14))} ${Math.floor((active.sub.done / active.sub.total) * 100)}%`);
  const quiet = now - (active.lastOutput ?? active.start);
  if (active.lastOutput && quiet > STALE_AFTER) parts.push(c.yellow(`sem saída há ${duration(quiet)}`));
  const text = [active.stage, active.text].filter(Boolean).join(' › ');
  if (text) parts.push(c.dim(text));
  const lines = [fit(head, width), fit(parts.join(c.dim(' · ')), width)];
  process.stdout.write(`${erase()}${lines.join('\n')}`);
  state.drawn = lines.length;
}

function startTicker() {
  stopTicker();
  if (tty) { state.ticker = setInterval(render, 120); state.ticker.unref?.(); return; }
  // Sem terminal (CI, pipe): um batimento periódico mostra que a etapa não travou.
  state.heartbeat = setInterval(() => {
    const active = state.active;
    if (!active) return;
    const text = [active.stage, active.text].filter(Boolean).join(' › ');
    console.log(`    … ${active.label}: ${duration(Date.now() - active.start)}${text ? ` — ${text}` : ''}`);
  }, 15000);
  state.heartbeat.unref?.();
}
function stopTicker() {
  if (state.ticker) clearInterval(state.ticker);
  if (state.heartbeat) clearInterval(state.heartbeat);
  state.ticker = null; state.heartbeat = null;
}

function record(line) { state.lines.push(`${new Date().toISOString()} ${line}`); }
function label(n) { return `[${n}/${state.total ?? '?'}]`; }

/** Contexto mostrado no relatório de falha (servidor, release...) e chave do histórico de tempos. */
export function setContext(values) { Object.assign(state.context, values); if ('timingKey' in values) state.estimates = undefined; }
export function setTotal(total) { state.total = total; }
export function total() { return state.total ?? state.count; }

/** Registra no arquivo de log sem imprimir. */
export function log(line) { record(line); }

/** Mensagem avulsa que não atrapalha o bloco de progresso. */
export function info(message) {
  record(message);
  clearLine();
  console.log(message);
  render();
}
export function warn(message) { info(c.yellow(`⚠ ${message}`)); }

/** Texto curto ao lado da etapa atual (ex.: "tentativa 3/15"). */
export function detail(text) {
  if (!state.active) return;
  state.active.text = text;
  record(`  ${text}`);
  render();
}

/** Sub-barra da etapa atual (ex.: bytes enviados). */
export function progress(done, total, text = '') {
  if (!state.active) return;
  state.active.sub = { done, total };
  state.active.text = text;
  if (tty) return;
  const pct = total ? Math.floor((done / total) * 100) : 100;
  if (pct >= state.lastPct + 25 || done >= total) {
    state.lastPct = pct;
    console.log(`    ${pct}% ${text}`);
  }
}

// `#12 [app builder 5/9] RUN npm ci` — linha de etapa do BuildKit em modo plain.
const BUILD_STEP = /^#\d+ \[([^\]]*?)\s*(\d+)\/(\d+)\]\s*(.*)$/;
// `Container 99-scrapper-app-1  Started` — saída do compose up.
const COMPOSE_EVENT = /^\s*(Container|Network|Volume|Image)\s+\S+\s+\S+/;

/**
 * Uma linha de saída do comando remoto em andamento. Vai inteira para o log;
 * na tela vira o texto da etapa, e as etapas do docker build alimentam a sub-barra.
 */
export function output(raw) {
  const line = String(raw).replace(/\x1b\[[0-9;]*[A-Za-z]/g, '').trimEnd();
  if (!line.trim()) return;
  record(`  │ ${line}`);
  const active = state.active;
  if (!active) return;
  active.lastOutput = Date.now();
  const step = line.match(BUILD_STEP);
  if (step) {
    const [, target, n, of, what] = step;
    active.stages ??= {};
    const stage = target || 'build';
    const previous = active.stages[stage];
    active.stages[stage] = { n: Math.max(Number(n), previous?.n ?? 0), of: Number(of) };
    const all = Object.values(active.stages);
    const sub = { done: all.reduce((sum, item) => sum + item.n - 1, 0), total: all.reduce((sum, item) => sum + item.of, 0) };
    // Um alvo novo (outro serviço do compose) aumenta o total; a barra não deve recuar por isso.
    if (!active.sub?.total || sub.done / sub.total >= active.sub.done / active.sub.total) active.sub = sub;
    active.stage = `[${stage} ${n}/${of}] ${what}`;
    active.text = '';
    if (!tty) console.log(`    ${active.stage}`);
    return;
  }
  if (COMPOSE_EVENT.test(line)) {
    active.stage = line.trim().replace(/\s{2,}/g, ' ');
    active.text = '';
    if (!tty) console.log(`    ${active.stage}`);
    return;
  }
  active.text = line.trim().replace(/^#\d+\s+[\d.]+\s+/, '');
}

/** Executa uma etapa numerada, medindo o tempo e anotando onde ela falhou. */
export async function step(stepLabel, task) {
  state.count += 1;
  const current = { n: state.count, label: stepLabel, text: '', start: Date.now() };
  state.active = current;
  state.lastPct = -1;
  record(`ETAPA ${current.n}/${state.total ?? '?'}: ${stepLabel}`);
  if (!tty) console.log(`${label(current.n)} ${stepLabel}...`);
  startTicker();
  render();
  try {
    const result = await task();
    const elapsed = Date.now() - current.start;
    stopTicker();
    state.active = null;
    state.done += 1;
    state.timings[stepKey(stepLabel)] = elapsed;
    record(`  ok (${seconds(elapsed)})`);
    clearLine();
    console.log(`${c.green('✓')} ${label(current.n)} ${stepLabel} ${c.dim(`(${seconds(elapsed)})`)}`);
    return result;
  } catch (error) {
    stopTicker();
    state.active = null;
    clearLine();
    if (error && typeof error === 'object' && !error.step) {
      error.step = { n: current.n, total: state.total, label: stepLabel, elapsed: Date.now() - current.start, at: new Date() };
    }
    throw error;
  }
}

/** Pula uma etapa que não se aplica, mantendo a numeração coerente. */
export function skip(stepLabel, reason) {
  state.count += 1;
  state.done += 1;
  record(`ETAPA ${state.count}/${state.total ?? '?'}: ${stepLabel} — pulada (${reason})`);
  console.log(`${c.dim('–')} ${label(state.count)} ${c.dim(`${stepLabel} (${reason})`)}`);
}

/** Fecha uma execução bem-sucedida: guarda os tempos para estimar a próxima. */
export function finish() {
  stopTicker();
  clearLine();
  saveTimings();
  return Date.now() - state.startedAt;
}

function hint(message, error) {
  const text = `${message}\n${error.stderr ?? ''}`;
  if (/permission denied/i.test(text)) return 'Falta permissão na VPS. Se foi um container que gravou como root, acrescente a pasta em persistentPaths. Senão, confira o dono do remotePath (autodeploy doctor).';
  if (/command not found|not found/i.test(text) && /pm2/.test(text)) return 'PM2 não está instalado na VPS: npm i -g pm2';
  if (/docker: command not found|Cannot connect to the Docker daemon|permission denied.*docker\.sock/i.test(text)) return 'Docker indisponível para este usuário. Rode: autodeploy doctor';
  if (/vazia ou ausente/.test(text)) return 'Edite o .env na VPS (ou rode deploy --include-env para enviar o local) e tente de novo.';
  if (/No space left/i.test(text)) return 'Disco da VPS cheio. Libere espaço (docker system prune, releases antigas).';
  if (/EADDRINUSE|address already in use|port is already allocated/i.test(text)) return 'Porta em uso por outro processo/container na VPS.';
  if (/Health check falhou/.test(text)) return 'A aplicação subiu mas não respondeu no health check. Veja: autodeploy logs';
  return null;
}

function shorten(text, max = 400) {
  const clean = String(text ?? '').trim();
  return clean.length > max ? `${clean.slice(0, max)}… (+${clean.length - max} caracteres, veja o log)` : clean;
}
const indent = (text) => String(text).split('\n').map((line) => `    ${line}`).join('\n');

/** Relatório de falha: qual etapa, quando, onde, qual comando, o que o servidor respondeu. */
export function failureReport(error, cwd = process.cwd()) {
  const parts = [];
  const where = error.step;
  parts.push(c.red(c.bold(where ? `✗ Falhou na etapa ${where.n}/${where.total ?? '?'}: ${where.label}` : '✗ Falha no comando')));
  const when = where ? `${where.at.toLocaleString('pt-BR')} — ${seconds(where.elapsed)} nesta etapa, ${seconds(Date.now() - state.startedAt)} no total` : clock();
  parts.push(`  Quando:  ${when}`);
  if (state.context.target) parts.push(`  Onde:    ${state.context.target}${state.context.release ? ` (release ${state.context.release})` : ''}`);
  if (error.command) parts.push(`  Comando: ${shorten(error.command, 300)}`);
  if (error.exitCode !== undefined) parts.push(`  Código de saída: ${error.exitCode}`);
  const stderr = String(error.stderr ?? '').trim();
  const stdout = String(error.stdout ?? '').trim();
  if (stderr) parts.push(`  Erro (stderr):\n${indent(shorten(stderr, 1500))}`);
  else if (error.exitCode !== undefined && !stdout) parts.push(`  O comando falhou sem escrever nenhuma mensagem — veja o comando acima.`);
  if (stdout && stdout !== stderr) parts.push(`  Saída (stdout):\n${indent(shorten(stdout.split('\n').slice(-15).join('\n'), 1500))}`);
  if (!error.command && error.message) parts.push(`  Motivo:  ${shorten(error.message, 1500)}`);
  const tip = hint(error.message ?? '', error);
  if (tip) parts.push(`  ${c.yellow('Dica:')}    ${tip}`);
  if (error.rolledBack) parts.push(`  ${c.green('Rollback:')} concluído — a release anterior (${error.rolledBack}) está ativa e o deploy novo foi descartado.`);
  if (error.original) parts.push(`  Falha original que causou o rollback: ${shorten(error.original.message, 300)}`);
  const file = flushLog(cwd, error);
  if (file) parts.push(c.dim(`  Log completo: ${file}`));
  return `\n${parts.join('\n')}\n`;
}

export function flushLog(cwd = process.cwd(), error) {
  try {
    const target = path.join(cwd, LOG_FILE);
    const extra = error ? ['', `FALHA: ${error.message}`, error.command ? `COMANDO: ${error.command}` : '', error.stderr ? `STDERR:\n${error.stderr}` : '', error.stdout ? `STDOUT:\n${error.stdout}` : ''].filter((line) => line !== '') : [];
    fs.writeFileSync(target, `${[...state.lines, ...extra].join('\n')}\n`);
    return LOG_FILE;
  } catch { return null; }
}
