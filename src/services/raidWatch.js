// Acompanha o chat da live onde as contas entraram numa raid (pelo "$raid <código>")
// e guarda, só para o admin, os itens que o bot anunciou no "DROPS DA RAID!".
// Se o fim da raid não aparecer dentro do limite, marca como incompleta e para de ler.
// Fica em data/raids-historico.json; não vai para os arquivos de drops nem para o overlay.
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { config } from '../config/env.js';
import { parsePrivmsg } from './twitchChat.js';
import { isAutoAccount } from './autoChat.js';
import { setRaidInProgress } from './raidState.js';

const IRC_URL = 'wss://irc-ws.chat.twitch.tv:443';
const DATA_DIR = new URL('../../data/', import.meta.url);
const FILE = new URL('raids-historico.json', DATA_DIR);
const MAX_ENTRIES = 30;
const RAID_HEADER = /^\s*DROPS\s+DA\s+RAID!/i;
// Drop avulso do canal ("DROP LENDÁRIO! fulano dropou ...") não é da raid.
const SINGLE_DROP = /^\s*DROP\S*\s+[^!|]*!/i;
const RAID_ITEM = /(\S+)\s+dropou\s+(.+?)\s*\(([^)]+)\)\s*$/i;

// Lê "fulano dropou Item (Raridade) | ciclano dropou ..." com ou sem o cabeçalho
// "DROPS DA RAID!" (as continuações e algumas listas vêm sem ele).
export function extractRaidDrops(text) {
  const raw = String(text).trim();
  if (!RAID_HEADER.test(raw) && SINGLE_DROP.test(raw)) return [];
  const drops = [];
  for (const segment of raw.replace(RAID_HEADER, '').split(/\s*\|\s*/)) {
    const match = segment.trim().match(RAID_ITEM);
    if (match) drops.push({ player: match[1], item: match[2].trim(), rarity: match[3].trim() });
  }
  return drops;
}
const RECONNECT_MS = 3000;

let history = [];
// Promessa da carga do arquivo: quem chamar load() durante a leitura espera ela terminar
// (antes, a 2ª chamada voltava na hora com o histórico vazio e as raids já feitas eram
// esquecidas a cada reinício).
let loading = null;
const watchers = new Set();
// "canal:código" -> encerra a leitura com o status dado (ex.: nenhuma conta mandou o "$raid").
const active = new Map();

function load() {
  loading ??= readHistory();
  return loading;
}

async function readHistory() {
  try {
    const saved = JSON.parse(await readFile(FILE, 'utf8'));
    if (Array.isArray(saved)) history = saved;
  } catch {
    history = [];
  }
  // Leituras que estavam em andamento quando o processo parou (reinício) continuam
  // pelo tempo que faltava; as que já passaram do limite são encerradas.
  const limitMs = config.raidWatch?.limitMs ?? 25 * 60000;
  for (const entry of history) {
    if (entry.status !== 'lendo') continue;
    const remaining = Date.parse(entry.startedAt) + limitMs - Date.now();
    if (remaining > 0) {
      console.log(`[Raid externa] Retomando a leitura de #${entry.channel} $raid ${entry.code} (${Math.ceil(remaining / 60000)} min restantes).`);
      readChat(entry, remaining);
    } else {
      entry.status = entry.drops?.length ? 'concluida' : 'incompleta';
      entry.endedAt = entry.endedAt ?? new Date().toISOString();
    }
  }
}

/**
 * Códigos de raid que já tiveram o "$raid" enviado (ou foram encerrados), para não
 * saudar/entrar de novo na mesma raid depois de um reinício.
 */
export async function handledRaidCodes() {
  await load();
  return history.filter((e) => e.sentAt || e.status !== 'lendo').map((e) => e.code);
}

// Nossas contas: as de TWITCH_AUTO_TOKENS já validadas e as de RAID_JOGAR_CONTAS
// (valem antes da 1ª validação, logo após reiniciar).
function isOwnAccount(player) {
  const login = String(player ?? '').replace(/^@/, '').toLowerCase();
  return isAutoAccount(login) || Boolean(config.raidWatch?.jogar?.accounts.includes(login));
}

// O arquivo guarda todos os drops da raid; o admin recebe só os das nossas contas
// (totalDrops = quantos itens a raid teve no total).
function publish() {
  if (!process.send || !process.connected) return;
  const list = history.map((entry) => ({
    ...entry,
    drops: entry.drops.filter((drop) => isOwnAccount(drop.player)),
    totalDrops: entry.drops.length,
  }));
  process.send({ type: 'raidHistory', list });
}

async function commit() {
  await mkdir(DATA_DIR, { recursive: true });
  await writeFile(FILE, JSON.stringify(history, null, 2))
    .catch((error) => console.warn(`[Raid externa] Não foi possível gravar o histórico: ${error.message}`));
  publish();
}

/**
 * Começa a ler o chat de #channel até o bot postar "DROPS DA RAID!" (concluída)
 * ou estourar o limite (incompleta). Retorna a entrada do histórico.
 */
export async function watchRaid({ channel, code, sent = true }) {
  await load();
  const settings = config.raidWatch;
  channel = String(channel).replace(/^#/, '').toLowerCase();
  const existing = history.find((e) => e.channel === channel && e.code === code && e.status === 'lendo');
  if (existing) return existing;

  const entry = {
    id: `${Date.now().toString(36)}-${code}`,
    channel,
    code,
    startedAt: new Date().toISOString(),
    endedAt: null,
    // null = capturada, o "$raid" ainda não saiu (saudação + espera).
    sentAt: sent ? new Date().toISOString() : null,
    status: 'lendo',
    drops: [],
  };
  history.unshift(entry);
  history = history.slice(0, MAX_ENTRIES);
  await commit();
  readChat(entry, settings.limitMs);
  return entry;
}

// Lê o chat de #entry.channel por até limitMs (ou até a lista de drops assentar).
function readChat(entry, limitMs) {
  const settings = config.raidWatch;
  const { channel, code } = entry;
  const bot = config.twitchChat?.botName ?? 'riftstreambot';
  let ws = null;
  let finished = false;
  let settleTimer = null;
  let reconnectTimer = null;

  const finish = async (status) => {
    if (finished) return;
    finished = true;
    clearTimeout(limitTimer);
    clearTimeout(settleTimer);
    clearTimeout(reconnectTimer);
    watchers.delete(stop);
    active.delete(`${channel}:${code}`);
    setRaidInProgress(`${channel}:${code}`, false, { confirmed: status === 'concluida' });
    try { ws?.close(); } catch { /* já fechado */ }
    entry.status = status;
    entry.endedAt = new Date().toISOString();
    console.log(`[Raid externa] #${channel} $raid ${code}: ${status} (${entry.drops.length} drop(s)).`);
    await commit();
  };
  // Desligamento do processo: só para de ler, sem encerrar a entrada — ela fica
  // "lendo" no arquivo e é retomada ao reiniciar (dentro do limite).
  const stop = () => {
    if (finished) return;
    finished = true;
    clearTimeout(limitTimer);
    clearTimeout(settleTimer);
    clearTimeout(reconnectTimer);
    watchers.delete(stop);
    active.delete(`${channel}:${code}`);
    setRaidInProgress(`${channel}:${code}`, false);
    try { ws?.close(); } catch { /* já fechado */ }
  };
  watchers.add(stop);
  active.set(`${channel}:${code}`, { entry, finish });
  // Enquanto lê (do "$raid" até o "DROPS DA RAID!" ou o limite), nenhum "$jogar" sai no nosso chat.
  setRaidInProgress(`${channel}:${code}`, true);

  const limitTimer = setTimeout(() => finish(entry.drops.length ? 'concluida' : 'incompleta'), limitMs);
  // Retomada com drops já recebidos: se nada mais chegar, encerra como concluída.
  if (entry.drops.length) settleTimer = setTimeout(() => finish('concluida'), settings.settleMs);

  const onMessage = (text) => {
    const drops = extractRaidDrops(text);
    if (!drops.length) return;
    entry.drops.push(...drops);
    commit();
    // A lista longa vem em várias mensagens: espera um pouco por continuações.
    clearTimeout(settleTimer);
    settleTimer = setTimeout(() => finish('concluida'), settings.settleMs);
  };

  const connect = () => {
    if (finished) return;
    ws = new WebSocket(IRC_URL);
    ws.addEventListener('open', () => {
      ws.send('CAP REQ :twitch.tv/tags');
      ws.send('PASS SCHMOOPIIE');
      ws.send(`NICK justinfan${Math.floor(10000 + Math.random() * 89999)}`);
      ws.send(`JOIN #${channel}`);
    });
    ws.addEventListener('message', (event) => {
      for (const line of String(event.data).split('\r\n')) {
        if (!line) continue;
        if (line.startsWith('PING')) { ws.send(line.replace('PING', 'PONG')); continue; }
        const msg = parsePrivmsg(line);
        if (msg && msg.nick === bot) onMessage(msg.text);
      }
    });
    ws.addEventListener('close', () => {
      if (finished) return;
      reconnectTimer = setTimeout(connect, RECONNECT_MS);
    });
    ws.addEventListener('error', () => { /* o close cuida da reconexão */ });
  };
  connect();
  return entry;
}

const key = (channel, code) => `${String(channel).replace(/^#/, '').toLowerCase()}:${code}`;

/** O "$raid" saiu: o admin deixa de mostrar a raid como aguardando. */
export async function markRaidSent({ channel, code }) {
  const watch = active.get(key(channel, code));
  if (!watch || watch.entry.sentAt) return;
  watch.entry.sentAt = new Date().toISOString();
  await commit();
}

/**
 * Guarda no histórico as mensagens que as nossas contas mandaram no chat da raid
 * (saudação e "$raid"), com o horário e o erro de quem falhou.
 */
export async function recordRaidMessages({ channel, code }, results, at = new Date()) {
  const watch = active.get(key(channel, code));
  const entry = watch?.entry
    ?? history.find((e) => `${e.channel}:${e.code}` === key(channel, code));
  if (!entry || !results.length) return;
  entry.messages = [...(entry.messages ?? []), ...results.map((r) => ({
    login: r.login ?? `conta ${r.index + 1}`,
    text: r.text ?? '',
    at: r.at ?? at.toISOString(),
    error: r.error ?? null,
  }))];
  await commit();
}

/** Encerra a leitura sem esperar o fim da raid (ex.: status 'sem-acesso'). */
export async function cancelRaidWatch({ channel, code }, status = 'incompleta') {
  await active.get(key(channel, code))?.finish(status);
}

export function stopRaidWatch() {
  for (const stop of [...watchers]) stop();
}

/** Carrega o histórico e manda a lista inicial ao admin. */
export async function startRaidWatch() {
  await load();
  await commit();
}
