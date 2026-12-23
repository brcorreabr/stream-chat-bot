import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { config } from '../config/env.js';
import { raidInProgress, whenRaidsEnd } from './raidState.js';

const IRC_URL = 'wss://irc-ws.chat.twitch.tv:443';
const VALIDATE_URL = 'https://id.twitch.tv/oauth2/validate';
const REFRESH_URL = 'https://twitchtokengenerator.com/api/v2/tokens/refresh';
const DATA_DIR = new URL('../../data/', import.meta.url);
const STATE_FILE = new URL('auto-chat.json', DATA_DIR);
const SEND_TIMEOUT_MS = 15000;

let timer = null;
let stopped = false;
// lastSentBy: horário do último envio por canal (o modo offstream pode mandar em outro canal).
let state = { lastSent: 0, lastSentBy: {}, accounts: [] };

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

class InvalidTokenError extends Error {}

async function loadState() {
  try {
    const saved = JSON.parse(await readFile(STATE_FILE, 'utf8'));
    const lastSentBy = saved.lastSentBy && typeof saved.lastSentBy === 'object' ? saved.lastSentBy : {};
    const own = config.twitchChat?.channel;
    if (own && !(own in lastSentBy) && Number(saved.lastSent)) lastSentBy[own] = Number(saved.lastSent);
    state = {
      lastSent: Number(saved.lastSent) || 0,
      lastSentBy,
      accounts: Array.isArray(saved.accounts) ? saved.accounts : [],
    };
  } catch {
    state = { lastSent: 0, lastSentBy: {}, accounts: [] };
  }
}

async function saveState() {
  await mkdir(DATA_DIR, { recursive: true });
  await writeFile(STATE_FILE, JSON.stringify(state));
}

function seedOf({ access, refresh }) {
  return createHash('sha256').update(`${access}|${refresh}`).digest('hex');
}

function currentTokens(index) {
  const fromEnv = config.autoChat.accounts[index];
  const seed = seedOf(fromEnv);
  const saved = state.accounts[index];
  if (saved?.seed === seed && (saved.access || saved.refresh)) {
    return { seed, access: saved.access || '', refresh: saved.refresh || '' };
  }
  return { seed, access: fromEnv.access, refresh: fromEnv.refresh };
}

async function validateToken(token) {
  const response = await fetch(VALIDATE_URL, {
    headers: { Authorization: `OAuth ${token}` },
    signal: AbortSignal.timeout(8000),
  });
  if (response.status === 401) throw new InvalidTokenError('token inválido ou expirado');
  if (!response.ok) throw new Error(`validação do token falhou (HTTP ${response.status})`);
  const info = await response.json();
  const scopes = info.scopes ?? [];
  if (!scopes.includes('chat:edit')) throw new Error(`o token de ${info.login} não tem o escopo chat:edit`);
  return { login: info.login, userId: info.user_id, clientId: info.client_id, scopes };
}

async function refreshTokens(refreshToken) {
  const response = await fetch(REFRESH_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({ refresh_token: refreshToken }),
    signal: AbortSignal.timeout(10000),
  });
  let data = null;
  try { data = await response.json(); } catch {  }
  const access = data?.access_token ?? data?.token;
  if (!response.ok || !access || data?.success === false) {
    throw new Error(`renovação do token falhou (HTTP ${response.status})`);
  }
  return { access, refresh: data.refresh_token ?? data.refresh ?? refreshToken };
}

// Logins das nossas contas (preenchido ao validar o token, antes de cada envio).
const ownLogins = new Set();
export function isAutoAccount(login) {
  return ownLogins.has(String(login ?? '').toLowerCase());
}

// Login de cada conta já validada (índice -> login em minúsculas).
const loginByIndex = new Map();

async function ensureAccount(index) {
  const account = await resolveAccount(index);
  const login = String(account.login).toLowerCase();
  ownLogins.add(login);
  loginByIndex.set(index, login);
  return account;
}

async function resolveAccount(index) {
  const tokens = currentTokens(index);
  if (tokens.access) {
    try {
      return { token: tokens.access, ...(await validateToken(tokens.access)) };
    } catch (error) {
      if (!(error instanceof InvalidTokenError) || !tokens.refresh) throw error;
    }
  } else if (!tokens.refresh) {
    throw new Error('sem token');
  }

  const renewed = await refreshTokens(tokens.refresh);
  state.accounts[index] = { seed: tokens.seed, access: renewed.access, refresh: renewed.refresh };
  await saveState().catch((error) => console.warn(`[Auto Chat] Não foi possível gravar o token renovado: ${error.message}`));
  const info = await validateToken(renewed.access);
  console.log(`[Auto Chat] Token de ${info.login} renovado.`);
  return { token: renewed.access, ...info };
}

// A conexão com o chat da Twitch às vezes cai antes de abrir (falha intermitente da rede/Twitch).
// Só tenta de novo se a mensagem ainda não saiu, para nunca mandar em dobro.
const SEND_ATTEMPTS = 3;
const RETRY_DELAY_MS = 3000;

async function sendWithAccount(token, login, channel, text) {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await sendOnce(token, login, channel, text);
    } catch (error) {
      if (!error.retryable || attempt >= SEND_ATTEMPTS) throw error;
      console.warn(`[Auto Chat] ${login}: ${error.message}; nova tentativa (${attempt + 1}/${SEND_ATTEMPTS}) em ${RETRY_DELAY_MS / 1000}s.`);
      await wait(RETRY_DELAY_MS);
    }
  }
}

function sendOnce(token, login, channel, text) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(IRC_URL);
    let sent = false;
    let done = false;
    const finish = (error) => {
      if (done) return;
      done = true;
      clearTimeout(timeout);
      try { ws.close(); } catch {  }
      if (error) reject(error); else resolve();
    };
    // Falha antes do PRIVMSG: nada saiu no chat, pode tentar de novo.
    const failConnection = (message) => {
      const error = new Error(message);
      error.retryable = !sent;
      finish(error);
    };
    const timeout = setTimeout(() => failConnection('tempo esgotado ao enviar'), SEND_TIMEOUT_MS);

    ws.addEventListener('open', () => {
      ws.send('CAP REQ :twitch.tv/tags twitch.tv/commands');
      ws.send(`PASS oauth:${token}`);
      ws.send(`NICK ${login}`);
      ws.send(`JOIN #${channel}`);
    });
    ws.addEventListener('message', (event) => {
      for (const line of String(event.data).split('\r\n')) {
        if (!line) continue;
        if (line.startsWith('PING')) ws.send(line.replace('PING', 'PONG'));
        else if (/NOTICE \* :Login authentication failed/i.test(line)) finish(new Error('login recusado pela Twitch'));
        else if (sent && new RegExp(` NOTICE #${channel} :`, 'i').test(line)) {
          // A Twitch recusou a mensagem (modo só seguidores, slow mode, ban, etc.).
          const id = /msg-id=([^; ]+)/.exec(line)?.[1];
          const reason = line.slice(line.indexOf(' :', line.indexOf('NOTICE')) + 2);
          const error = new Error(`mensagem recusada pela Twitch${id ? ` (${id})` : ''}: ${reason}`);
          error.twitchId = id;
          finish(error);
        }
        else if (/ 366 /.test(line) && !sent) {
          sent = true;
          ws.send(`PRIVMSG #${channel} :${text}`);
          setTimeout(() => finish(), 1500);
        }
      }
    });
    ws.addEventListener('error', () => failConnection('falha na conexão com o chat'));
    // Fechou antes de a mensagem sair (sem erro): não espera o tempo esgotar.
    ws.addEventListener('close', () => { if (!sent) failConnection('conexão com o chat fechada antes do envio'); });
  });
}

async function sendRound() {
  const { accounts, message, staggerMs, channel } = config.autoChat;
  for (let index = 0; index < accounts.length; index += 1) {
    if (stopped) return;
    if (index > 0) await wait(staggerMs);
    try {
      const { token, login } = await ensureAccount(index);
      await sendWithAccount(token, login, channel, message);
      console.log(`[Auto Chat] ${login} enviou "${message}" em #${channel}.`);
    } catch (error) {
      console.warn(`[Auto Chat] Conta ${index + 1}: não foi possível enviar (${error.message}).`);
    }
  }
}

function schedule(delayMs) {
  if (stopped) return;
  timer = setTimeout(async () => {
    timer = null;
    // Raid de outro canal em andamento: um "$jogar" agora tiraria as contas do lobby da raid.
    if (raidInProgress()) {
      console.log('[Auto Chat] Raid em andamento: o "$jogar" automático espera a raid terminar.');
      await whenRaidsEnd();
      if (stopped) return;
    }
    const now = Date.now();
    await sendRound();
    state.lastSentBy[config.autoChat.channel] = now;
    if (config.autoChat.channel === config.twitchChat?.channel) state.lastSent = now;
    await saveState().catch((error) => console.warn(`[Auto Chat] Não foi possível gravar o horário: ${error.message}`));
    schedule(config.autoChat.intervalMs);
  }, Math.max(0, delayMs));
}

export async function startAutoChat() {
  if (!config.autoChat?.channel) return;
  stopped = false;
  await loadState();
  const { intervalMs, accounts, message } = config.autoChat;
  const delay = (Number(state.lastSentBy[config.autoChat.channel]) || 0) + intervalMs - Date.now();
  const minutes = Math.max(0, Math.round(delay / 60000));
  const renewable = accounts.filter((account) => account.refresh).length;
  console.log(`[Auto Chat] "${message}" em #${config.autoChat.channel} por ${accounts.length} conta(s) a cada ${Math.round(intervalMs / 60000)} min (${renewable} com renovação automática); próximo envio em ${minutes} min.`);
  schedule(delay);
}

export async function sendFromFirstAccount(text) {
  const { channel } = config.twitchChat;
  if (!state.accounts.length) await loadState();
  const { token, login } = await ensureAccount(0);
  await sendWithAccount(token, login, channel, text);
  return { login, channel };
}

/**
 * Envia pela conta automática com o login informado (vazio = a 1ª conta).
 */
async function findAccountByLogin(wanted) {
  if (!state.accounts.length) await loadState();
  for (const index of config.autoChat.accounts.keys()) {
    const known = loginByIndex.get(index);
    if (known && known !== wanted) continue;
    let account;
    try {
      account = await ensureAccount(index);
    } catch {
      continue;
    }
    if (String(account.login).toLowerCase() === wanted) return account;
  }
  throw new Error(`a conta ${wanted} não está entre as contas de TWITCH_AUTO_TOKENS (ou o token dela falhou)`);
}

/** Token e dados (userId, clientId, scopes) da conta automática com esse login. */
export async function getAccountAuth(wantedLogin) {
  return findAccountByLogin(String(wantedLogin ?? '').trim().replace(/^@/, '').toLowerCase());
}

export async function sendFromAccount(wantedLogin, text) {
  const wanted = String(wantedLogin ?? '').trim().toLowerCase();
  if (!wanted) return sendFromFirstAccount(text);
  const { channel } = config.twitchChat;
  const account = await findAccountByLogin(wanted);
  await sendWithAccount(account.token, account.login, channel, text);
  return { login: account.login, channel };
}

/** Envia o texto de cada conta da lista (por login), em sequência, ao canal informado. */
export async function sendFromAccounts(logins, channel, text, gapMs = 1000) {
  const results = [];
  for (const [position, raw] of logins.entries()) {
    if (position > 0) await wait(gapMs);
    const wanted = String(raw).trim().replace(/^@/, '').toLowerCase();
    try {
      const account = await findAccountByLogin(wanted);
      await sendWithAccount(account.token, account.login, channel, text);
      results.push({ login: account.login });
    } catch (error) {
      results.push({ login: wanted, error: error.message });
    }
  }
  return results;
}

/**
 * Envia o texto das contas automáticas (em sequência) ao canal informado.
 * `indexes` limita a algumas contas (ex.: reenviar só as que falharam).
 * `text` pode ser uma função (login) => texto, para mensagens por conta.
 */
export async function sendFromAllAccounts(channel, text, gapMs = 1000, indexes = null) {
  if (!state.accounts.length) await loadState();
  const results = [];
  const all = config.autoChat.accounts.map((_, index) => index);
  const targets = indexes ? all.filter((index) => indexes.includes(index)) : all;
  for (const [position, index] of targets.entries()) {
    if (position > 0) await wait(gapMs);
    let login = null;
    let body = typeof text === 'function' ? null : text;
    try {
      const account = await ensureAccount(index);
      login = account.login;
      body = typeof text === 'function' ? text(login) : text;
      await sendWithAccount(account.token, login, channel, body);
      results.push({ index, login, text: body, at: new Date().toISOString() });
    } catch (error) {
      results.push({ index, login, text: body, at: new Date().toISOString(), error: error.message, twitchId: error.twitchId ?? null });
    }
  }
  return results;
}

let manualBusy = false;

/**
 * Botão do admin: manda TWITCH_AUTO_MENSAGEM agora, por todas as contas, no TWITCH_CANAL.
 * Se alguma conta conseguir, conta como o envio periódico (o próximo fica para daqui a
 * TWITCH_AUTO_INTERVALO_MIN). Recusa durante uma raid, que tiraria as contas do lobby.
 */
export async function sendJogarNow() {
  if (!config.autoChat?.channel) throw new Error('$jogar automático não configurado (TWITCH_CANAL e TWITCH_AUTO_TOKENS)');
  if (raidInProgress()) throw new Error('há uma raid em andamento; o "$jogar" agora tiraria as contas do lobby');
  if (manualBusy) throw new Error('já há um envio em andamento');
  manualBusy = true;
  try {
    const { channel, message, staggerMs } = config.autoChat;
    const results = await sendFromAllAccounts(channel, message, staggerMs);
    for (const r of results) {
      if (r.error) console.warn(`[Auto Chat] Conta ${r.index + 1}${r.login ? ` (${r.login})` : ''}: não foi possível enviar pelo admin (${r.error}).`);
      else console.log(`[Auto Chat] ${r.login} enviou "${message}" em #${channel} (admin).`);
    }
    if (results.some((r) => !r.error)) {
      const now = Date.now();
      state.lastSentBy[channel] = now;
      if (channel === config.twitchChat?.channel) state.lastSent = now;
      await saveState().catch((error) => console.warn(`[Auto Chat] Não foi possível gravar o horário: ${error.message}`));
      // Reagenda só se o timer estiver esperando; durante a espera de uma raid ele se reagenda sozinho.
      if (timer && !stopped) {
        clearTimeout(timer);
        schedule(config.autoChat.intervalMs);
      }
    }
    return { channel, message, results: results.map(({ index, login, error }) => ({ index, login, error: error ?? null })) };
  } finally {
    manualBusy = false;
  }
}

export function stopAutoChat() {
  stopped = true;
  clearTimeout(timer);
  timer = null;
}
