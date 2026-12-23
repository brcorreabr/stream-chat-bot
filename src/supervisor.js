// Supervisor: serve a página admin (em 127.0.0.1; na rede local com ADMIN_REDE + senha) e roda a bridge (src/index.js)
// como processo filho. Ao salvar variáveis no admin, grava o .env e reinicia só a
// bot — o admin continua no ar.
import { stamp } from './config/logTime.js';
import { spawn } from 'node:child_process';
import { createHmac, timingSafeEqual } from 'node:crypto';
import os from 'node:os';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readSchema, readEnv, writeEnv, SUPERVISOR_KEYS } from './admin/envFile.js';
import { ADMIN_HTML, LOGIN_HTML } from './admin/adminPage.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ENV_PATH = path.join(ROOT, '.env');
const EXAMPLE_PATH = path.join(ROOT, '.env.example');
const BRIDGE_ENTRY = path.join(ROOT, 'src', 'index.js');

// O .env tem prioridade sobre as variáveis de ambiente do sistema/pm2.
const STARTUP_ENV = readEnv(ENV_PATH);
const ADMIN_PORT = Number(STARTUP_ENV.ADMIN_PORT || process.env.ADMIN_PORT) || 8792;
const MODE_LABEL = 'RiftStream Chat Bot';
const PAGE_HTML = ADMIN_HTML.replaceAll('OBS JSON Bridge', MODE_LABEL);
const LOGIN_PAGE_HTML = LOGIN_HTML.replaceAll('OBS JSON Bridge', MODE_LABEL);
const LOOPBACK_NAMES = new Set(['127.0.0.1', 'localhost', '[::1]']);

// Admin na rede local: só com ADMIN_REDE ligado E uma senha de 8+ caracteres. Do próprio
// PC (127.0.0.1/localhost) continua sem senha; de outro aparelho da rede, pede a senha.
const ADMIN_PASSWORD = String(STARTUP_ENV.ADMIN_SENHA ?? process.env.ADMIN_SENHA ?? '');
const NETWORK_WANTED = /^(on|1|true|sim)$/i.test(String(STARTUP_ENV.ADMIN_REDE ?? process.env.ADMIN_REDE ?? '').trim());
const MIN_PASSWORD = 8;
const NETWORK_MODE = NETWORK_WANTED && ADMIN_PASSWORD.length >= MIN_PASSWORD;
const ADMIN_HOST = NETWORK_MODE ? '0.0.0.0' : '127.0.0.1';
const SESSION_COOKIE = 'chatbot_admin';
const SESSION_MAX_AGE_S = 30 * 24 * 3600;
// O cookie é derivado da senha: trocar ADMIN_SENHA desloga todos os aparelhos.
const SESSION_TOKEN = NETWORK_MODE ? createHmac('sha256', ADMIN_PASSWORD).update('stream-chat-bot admin').digest('hex') : '';
const LOGIN_MAX_FAILS = 5;
const LOGIN_BLOCK_MS = 5 * 60 * 1000;
const loginFails = new Map(); // ip -> { fails, until }

const STOP_TIMEOUT_MS = 8000;
const CRASH_RESTART_DELAY_MS = 5000;
const MIN_HEALTHY_UPTIME_MS = 30000;
const MAX_LOG_LINES = 300;
const MAX_BODY_BYTES = 256 * 1024;

// ---------- Logs ----------
const logs = [];
function pushLog(line) {
  logs.push(line);
  if (logs.length > MAX_LOG_LINES) logs.splice(0, logs.length - MAX_LOG_LINES);
}
function log(message) {
  const line = `[Supervisor] ${message}`;
  console.log(line);
  pushLog(stamp(line));
}
function pipeLines(stream, target) {
  let pending = '';
  stream.setEncoding('utf8');
  stream.on('data', (chunk) => {
    target.write(chunk);
    const parts = (pending + chunk).split(/\r?\n/);
    pending = parts.pop();
    for (const part of parts) pushLog(part.replace(/\x1b\[[0-9;]*m/g, ''));
  });
  stream.on('end', () => { if (pending) pushLog(pending); pending = ''; });
}

// ---------- Bridge (processo filho) ----------
let child = null;
let state = 'stopped';
let since = null;
let stopRequested = false;
let crashTimer = null;
let exitWaiters = [];
let queue = Promise.resolve();
let exiting = false;
// Raids com envio recusado (vêm da bridge por IPC) e pedidos de reenviar/descartar em andamento.
let raids = [];
let raidHistory = [];
const raidRequests = new Map();
let raidReqSeq = 0;
const RAID_ACTION_TIMEOUT_MS = 30000;

// Pede algo à bridge por IPC e espera a resposta com o mesmo reqId.
function bridgeRequest(type, payload, timeoutMs = RAID_ACTION_TIMEOUT_MS) {
  if (!child || !child.connected) return Promise.reject(new Error('A bridge não está rodando.'));
  const reqId = ++raidReqSeq;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { raidRequests.delete(reqId); reject(new Error('A bridge não respondeu a tempo.')); }, timeoutMs);
    raidRequests.set(reqId, (result) => { raidRequests.delete(reqId); clearTimeout(timer); resolve(result); });
    child.send({ type, reqId, ...payload });
  });
}
const raidAction = (action, id) => bridgeRequest('raidAction', { action, id });

// Ambiente do bot sem as variáveis que o admin controla (as do .env.example e as do .env):
// uma variável apagada no admin não volta pelo ambiente do sistema/pm2.
function bridgeEnv() {
  const env = { ...process.env };
  const keys = [...readSchema(EXAMPLE_PATH).flatMap((g) => g.keys.map((k) => k.key)), ...Object.keys(readEnv(ENV_PATH))];
  for (const key of keys) delete env[key];
  return env;
}

function startBridge() {
  if (child || exiting) return;
  clearTimeout(crashTimer);
  state = 'starting';
  log('Iniciando o bot...');
  // Sem injetar o .env: a bridge lê o arquivo sozinha (com prioridade) e pega os valores novos.
  const proc = spawn(process.execPath, [BRIDGE_ENTRY], {
    cwd: ROOT,
    env: bridgeEnv(),
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    windowsHide: true,
  });
  child = proc;
  const startedAt = Date.now();
  pipeLines(proc.stdout, process.stdout);
  pipeLines(proc.stderr, process.stderr);
  proc.on('spawn', () => { if (child === proc) { state = 'running'; since = startedAt; } });
  proc.on('error', (error) => log(`Falha ao iniciar a bridge: ${error.message}`));
  proc.on('message', (message) => {
    if (message?.type === 'raids' && Array.isArray(message.list)) raids = message.list;
    else if (message?.type === 'raidHistory' && Array.isArray(message.list)) raidHistory = message.list;
    else if (message?.type === 'raidActionResult') raidRequests.get(message.reqId)?.(message);
  });
  proc.on('exit', (code, signal) => {
    if (child !== proc) return;
    child = null;
    since = null;
    const waiters = exitWaiters;
    exitWaiters = [];
    if (stopRequested) {
      stopRequested = false;
      state = 'stopped';
      log('Bridge encerrada.');
    } else if (!exiting) {
      state = 'crashed';
      const uptime = Date.now() - startedAt;
      log(`Bridge saiu sozinha (código ${code ?? signal}).`);
      if (uptime >= MIN_HEALTHY_UPTIME_MS) {
        log(`Reiniciando em ${CRASH_RESTART_DELAY_MS / 1000}s...`);
        crashTimer = setTimeout(() => enqueue(startBridge), CRASH_RESTART_DELAY_MS);
      } else {
        log('Saiu logo depois de iniciar (provável erro de configuração). Corrija no admin e salve para tentar de novo.');
      }
    }
    for (const resolve of waiters) resolve();
  });
}

function stopBridge() {
  clearTimeout(crashTimer);
  const proc = child;
  if (!proc) return Promise.resolve();
  stopRequested = true;
  state = 'stopping';
  const exited = new Promise((resolve) => exitWaiters.push(resolve));
  try { proc.send({ type: 'shutdown' }); } catch { proc.kill(); }
  const killer = setTimeout(() => {
    log('Bridge não encerrou a tempo; forçando.');
    proc.kill('SIGKILL');
  }, STOP_TIMEOUT_MS);
  return exited.finally(() => clearTimeout(killer));
}

function enqueue(task) {
  queue = queue.then(task).catch((error) => log(`Erro: ${error.message}`));
  return queue;
}
const restartBridge = () => enqueue(async () => { await stopBridge(); startBridge(); });

// ---------- Config ----------
function configPayload() {
  const groups = readSchema(EXAMPLE_PATH);
  const values = readEnv(ENV_PATH);
  const known = new Set(groups.flatMap((g) => g.keys.map((k) => k.key)));
  const extra = Object.keys(values).filter((key) => !known.has(key));
  if (extra.length) {
    groups.push({
      title: 'Outras',
      help: 'Variáveis presentes no .env que não estão no .env.example.',
      keys: extra.map((key) => ({ key, example: '', secret: /PASSWORD|SENHA|TOKEN|SECRET/.test(key), supervisor: SUPERVISOR_KEYS.has(key) })),
    });
  }
  return { groups, values };
}

function applyUpdates(updates) {
  if (!updates || typeof updates !== 'object' || Array.isArray(updates)) throw new Error('Formato inválido.');
  const clean = {};
  for (const [key, value] of Object.entries(updates)) {
    if (!/^[A-Z][A-Z0-9_]*$/.test(key)) throw new Error(`Nome de variável inválido: ${key}`);
    if (typeof value !== 'string') throw new Error(`${key}: valor precisa ser texto.`);
    clean[key] = value.trim();
  }
  const changed = writeEnv(ENV_PATH, clean);
  if (changed.length) log(`.env atualizado: ${changed.join(', ')}`);
  const bridgeKeys = changed.filter((key) => !SUPERVISOR_KEYS.has(key));
  if (bridgeKeys.length || (changed.length && state !== 'running')) restartBridge();
  return { changed, needsFullRestart: changed.some((key) => SUPERVISOR_KEYS.has(key)) };
}

// ---------- HTTP ----------
function send(res, status, body, type = 'application/json; charset=utf-8') {
  res.writeHead(status, {
    'Content-Type': type,
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'no-referrer',
    'Content-Security-Policy': "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src https://static-cdn.jtvnw.net https://cdn.7tv.app; connect-src 'self'; frame-ancestors 'none'",
  });
  res.end(typeof body === 'string' ? body : JSON.stringify(body));
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) { reject(new Error('Corpo grande demais.')); req.destroy(); return; }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')); }
      catch { reject(new Error('JSON inválido.')); }
    });
    req.on('error', reject);
  });
}

const cleanIp = (addr) => String(addr || '').replace(/^::ffff:/i, '');
const isLoopbackIp = (ip) => ip === '::1' || /^127\./.test(ip);
// Faixas de rede local (IPv4). 127.x fica de fora de propósito: loopback é o caminho sem senha.
function isLanIp(ip) {
  const m = /^(\d+)\.(\d+)\.\d+\.\d+$/.exec(ip);
  if (!m) return false;
  const [a, b] = [Number(m[1]), Number(m[2])];
  return a === 10 || (a === 192 && b === 168) || (a === 172 && b >= 16 && b <= 31) || (a === 169 && b === 254);
}
const MACHINE_NAMES = new Set([os.hostname().toLowerCase(), `${os.hostname().toLowerCase()}.local`]);

/**
 * Quem pode falar com o admin: 'local' (este PC, sem senha), 'lan' (outro aparelho da rede,
 * com senha) ou null (recusado). O Host precisa ser loopback, um IP da rede ou o nome do PC,
 * o que barra DNS rebinding; POST exige Origin igual e JSON, o que barra outros sites postando.
 */
function accessLevel(req) {
  let host;
  try { host = new URL(`http://${req.headers.host}`); } catch { return null; }
  const remote = cleanIp(req.socket.remoteAddress);
  let level = null;
  if (LOOPBACK_NAMES.has(host.hostname) && isLoopbackIp(remote)) level = 'local';
  else if (NETWORK_MODE && (isLanIp(remote) || isLoopbackIp(remote))
    && (isLanIp(host.hostname) || MACHINE_NAMES.has(host.hostname.toLowerCase()))) level = 'lan';
  if (!level) return null;
  if (req.method === 'POST') {
    const origin = req.headers.origin;
    if (origin && origin !== `http://${req.headers.host}`) return null;
    if (!String(req.headers['content-type'] || '').startsWith('application/json')) return null;
  }
  return level;
}

function hasSession(req) {
  const match = /(?:^|;\s*)chatbot_admin=([0-9a-f]{64})/.exec(String(req.headers.cookie || ''));
  return Boolean(match) && timingSafeEqual(Buffer.from(match[1]), Buffer.from(SESSION_TOKEN));
}

function checkPassword(given) {
  const a = createHmac('sha256', 'cmp').update(String(given ?? '')).digest();
  const b = createHmac('sha256', 'cmp').update(ADMIN_PASSWORD).digest();
  return timingSafeEqual(a, b);
}

async function handleLogin(req, res) {
  const ip = cleanIp(req.socket.remoteAddress);
  const entry = loginFails.get(ip);
  if (entry && entry.until > Date.now()) return send(res, 429, { error: 'Muitas tentativas. Espere alguns minutos.' });
  const { senha } = await readJson(req);
  if (!checkPassword(senha)) {
    const expired = entry && entry.until && entry.until <= Date.now(); // bloqueio anterior já venceu
    const fails = (entry && !expired ? entry.fails : 0) + 1;
    loginFails.set(ip, { fails, until: fails >= LOGIN_MAX_FAILS ? Date.now() + LOGIN_BLOCK_MS : 0 });
    log(`Senha errada no admin vinda de ${ip}${fails >= LOGIN_MAX_FAILS ? ' (bloqueado por 5 min)' : ''}.`);
    return send(res, 401, { error: 'Senha incorreta.' });
  }
  loginFails.delete(ip);
  log(`Login no admin a partir de ${ip}.`);
  res.setHeader('Set-Cookie', `${SESSION_COOKIE}=${SESSION_TOKEN}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${SESSION_MAX_AGE_S}`);
  return send(res, 200, { ok: true });
}

const server = http.createServer(async (req, res) => {
  const level = accessLevel(req);
  if (!level) return send(res, 403, { error: 'Acesso negado.' });
  const { pathname } = new URL(req.url, 'http://local');
  try {
    if (level === 'lan' && !hasSession(req)) {
      if (req.method === 'POST' && pathname === '/api/login') return await handleLogin(req, res);
      if (req.method === 'GET' && (pathname === '/' || pathname === '/admin')) return send(res, 200, LOGIN_PAGE_HTML, 'text/html; charset=utf-8');
      return send(res, 401, { error: 'Faça login no admin.' });
    }
    if (req.method === 'GET' && (pathname === '/' || pathname === '/admin')) return send(res, 200, PAGE_HTML, 'text/html; charset=utf-8');
    if (req.method === 'GET' && pathname === '/api/config') return send(res, 200, configPayload());
    if (req.method === 'GET' && pathname === '/api/status') {
      return send(res, 200, { state, since, logs, raids, raidHistory });
    }
    if (req.method === 'POST' && pathname === '/api/config') return send(res, 200, applyUpdates((await readJson(req)).updates));
    if (req.method === 'POST' && pathname === '/api/raids') {
      const { action, id } = await readJson(req);
      if (!['retry', 'dismiss'].includes(action) || typeof id !== 'string') return send(res, 400, { error: 'Pedido inválido.' });
      const result = await raidAction(action, id);
      return send(res, result.ok ? 200 : 400, result.ok ? { ok: true, results: result.results ?? [] } : { error: result.error });
    }
    if (req.method === 'POST' && pathname === '/api/jogar') {
      await readJson(req);
      const result = await bridgeRequest('jogarNow', {}, 180000); // várias contas, com novas tentativas
      return send(res, result.ok ? 200 : 400, result.ok
        ? { ok: true, channel: result.channel, message: result.message, results: result.results ?? [] }
        : { error: result.error });
    }
    if (req.method === 'POST' && pathname === '/api/restart') { await readJson(req); restartBridge(); return send(res, 200, { ok: true }); }
    send(res, 404, { error: 'Não encontrado.' });
  } catch (error) {
    send(res, 400, { error: error.message });
  }
});

server.on('error', (error) => {
  console.error(`[Supervisor] Não consegui abrir o admin em ${ADMIN_HOST}:${ADMIN_PORT}: ${error.message}`);
  console.error('[Supervisor] Mude ADMIN_PORT no .env ou feche o processo que usa a porta.');
  process.exit(1);
});

server.listen(ADMIN_PORT, ADMIN_HOST, () => {
  if (NETWORK_MODE) {
    const lan = Object.values(os.networkInterfaces()).flat().filter((i) => i && i.family === 'IPv4' && isLanIp(i.address)).map((i) => `http://${i.address}:${ADMIN_PORT}`);
    log(`[${MODE_LABEL}] Admin em http://127.0.0.1:${ADMIN_PORT} e na rede local (com senha): ${lan.join(', ') || 'sem IP de rede local'}`);
  } else {
    log(`[${MODE_LABEL}] Admin em http://${ADMIN_HOST}:${ADMIN_PORT}`);
    if (NETWORK_WANTED) log(`ADMIN_REDE está ligado, mas ADMIN_SENHA precisa ter ao menos ${MIN_PASSWORD} caracteres: o admin ficou só neste PC.`);
  }
  startBridge();
});

let closing = false;
async function exitSupervisor(signal) {
  if (closing) return;
  closing = true;
  exiting = true; // impede reinícios pendentes de subir outra bridge
  log(`Recebido ${signal}. Encerrando...`);
  await stopBridge();
  server.close();
  process.exit(0);
}
process.on('SIGINT', () => exitSupervisor('SIGINT'));
process.on('SIGTERM', () => exitSupervisor('SIGTERM'));
