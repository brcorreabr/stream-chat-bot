import { config } from '../config/env.js';
// Painel de chat não existe neste projeto: no-ops.
const recordChatMessage = () => {};
const recordChatClear = () => {};

const IRC_URL = 'wss://irc-ws.chat.twitch.tv:443';
const RECONNECT_MIN_MS = 2000;
const RECONNECT_MAX_MS = 60000;
const DROP_PATTERN = /DROP\s+([^!]+)!\s*(\S+)\s+dropou\s+(.+?)\s*\(([^)]+)\)/i;
const FORGE_PATTERN = /FORJA\s+([^!]+)!\s*(\S+)\s+fundiu\s+(\d+)\s+(.+?)\s+e\s+conseguiu\s+(.+?)\s*\(([^)]+)\)\s*!/i;

let socket = null;
let stopped = false;
let reconnectDelay = RECONNECT_MIN_MS;
let reconnectTimer = null;
let onCommand = null;
let onDrop = null;
let onFirstMessage = null;
let onPlay = null;

export function parseForgeMessage(text) {
  const match = String(text).match(FORGE_PATTERN);
  if (!match) return null;
  const [, title, player, count, inputs, item, rarity] = match;
  return {
    title: `FORJA ${title.trim()}!`,
    player,
    count: Number(count),
    inputs: inputs.trim(),
    item: item.trim(),
    rarity: rarity.trim(),
  };
}

export function parseDropMessage(text) {
  const match = String(text).match(DROP_PATTERN);
  if (!match) return null;
  const [, title, player, item, rarity] = match;
  return { title: `DROP ${title.trim()}!`, player, item: item.trim(), rarity: rarity.trim() };
}

const RAID_HEADER = /^\s*DROPS\s+DA\s+RAID!\s*/i;
const RAID_ITEM = /^(\S+)\s+dropou\s+(.+?)\s*\(([^)]+)\)$/i;
// Só as raridades de RAID_RARIDADES (.env) são contabilizadas; o resto é ignorado.
const RAID_RARITIES = config.tuning.raidRarities;
const rarityKey = (rarity) => String(rarity || '').normalize('NFD').replace(/[^a-zA-Z]/g, '').toLowerCase();
export const isCountedRaidDrop = (drop) => RAID_RARITIES.has(rarityKey(drop.rarity));

// "DROPS DA RAID! a dropou X (R) | b dropou Y (R) | ..." — o bot quebra em várias
// mensagens e as continuações vêm sem o cabeçalho, só com os itens separados por "|".
export function parseRaidDrops(text) {
  const raw = String(text).trim();
  const hasHeader = RAID_HEADER.test(raw);
  if (!hasHeader && /^DROP\S*\s+[^!]*!/i.test(raw)) return null;
  const segments = raw.replace(RAID_HEADER, '').split(/\s*\|\s*/).filter(Boolean);
  if (!segments.length) return null;
  const drops = [];
  for (const segment of segments) {
    const match = segment.trim().match(RAID_ITEM);
    if (!match) return null;
    const [, player, item, rarity] = match;
    drops.push({ title: 'DROP DA RAID!', player, item: item.trim(), rarity: rarity.trim(), raid: true });
  }
  return drops;
}

// Com "CAP REQ :twitch.tv/tags" as linhas chegam como "@k=v;k=v :nick!... PRIVMSG #canal :texto".
function parseTags(raw) {
  const tags = {};
  for (const pair of raw.split(';')) {
    const index = pair.indexOf('=');
    if (index > 0) tags[pair.slice(0, index)] = pair.slice(index + 1);
  }
  return tags;
}

// Valores de tag escapam espaço como \s, ";" como \: e "\" como \\.
function unescapeTag(value) {
  return String(value ?? '').replace(/\\(.)/g, (_, c) => ({ s: ' ', ':': ';', '\\': '\\', r: '', n: '' }[c] ?? c)).trim();
}

// emotes=25:0-4,12-16/1902:6-10 -> [{ id, s, e }] (posições em code points).
function parseEmotes(raw) {
  const list = [];
  for (const part of String(raw || '').split('/')) {
    const [id, ranges] = part.split(':');
    if (!/^[\w-]+$/.test(id || '') || !ranges) continue;
    for (const range of ranges.split(',')) {
      const [s, e] = range.split('-').map(Number);
      if (Number.isInteger(s) && Number.isInteger(e) && e >= s) list.push({ id, s, e });
    }
  }
  return list.sort((a, b) => a.s - b.s);
}

function messageFields(tags) {
  return {
    color: tags.color || '',
    id: tags.id || '',
    userId: tags['user-id'] || '',
    roomId: tags['room-id'] || '',
    badges: (tags.badges || '').split(',').map((badge) => badge.split('/')[0]).filter(Boolean),
    returning: tags['returning-chatter'] === '1',
    emotes: parseEmotes(tags.emotes),
  };
}

const NOTICE_TITLES = {
  sub: 'Nova inscrição', resub: 'Reinscrição', subgift: 'Inscrição de presente', submysterygift: 'Inscrições de presente',
  giftpaidupgrade: 'Inscrição continuada', anongiftpaidupgrade: 'Inscrição continuada', primepaidupgrade: 'Inscrição continuada',
  raid: 'Raid', unraid: 'Raid cancelada', ritual: 'Novo no chat', bitsbadgetier: 'Nova insígnia de bits',
  announcement: 'Anúncio', viewermilestone: 'Sequência de visualizações alcançada', communitypayforward: 'Presente retribuído',
  standardpayforward: 'Presente retribuído', charitydonation: 'Doação para caridade', onetapgiftredeemed: 'Presente',
};

// USERNOTICE: inscrições, raids, sequência de visualizações etc. O texto do espectador (se houver) vem no final.
export function parseUserNotice(line) {
  const match = String(line).match(/^@(\S+) :tmi\.twitch\.tv USERNOTICE #\S+(?: :(.*))?$/);
  if (!match) return null;
  const tags = parseTags(match[1]);
  const login = (tags.login || '').toLowerCase();
  const kind = tags['msg-id'] || '';
  const reward = Number(tags['msg-param-copoReward']) || 0;
  return {
    nick: login,
    text: match[2] || '',
    firstMsg: false,
    displayName: unescapeTag(tags['display-name']) || login,
    ...messageFields(tags),
    notice: {
      kind,
      title: NOTICE_TITLES[kind] || 'Aviso',
      system: unescapeTag(tags['system-msg']),
      reward,
    },
  };
}

export function parsePrivmsg(line) {
  let rest = String(line);
  let tags = {};
  if (rest.startsWith('@')) {
    const space = rest.indexOf(' ');
    if (space < 0) return null;
    tags = parseTags(rest.slice(1, space));
    rest = rest.slice(space + 1);
  }
  const match = rest.match(/^:([^!\s]+)!\S+ PRIVMSG #\S+ :(.*)$/);
  if (!match) return null;
  // first-msg=1: é a primeira mensagem dessa pessoa no canal, desde sempre.
  return {
    nick: match[1].toLowerCase(),
    text: match[2],
    firstMsg: tags['first-msg'] === '1',
    displayName: (tags['display-name'] || '').replace(/\\s/g, ' ').trim() || match[1],
    ...messageFields(tags),
  };
}

// CLEARMSG (mensagem apagada) e CLEARCHAT (ban, suspensão ou chat limpo).
export function parseClear(line) {
  const match = String(line).match(/^@(\S+) :tmi\.twitch\.tv (CLEARMSG|CLEARCHAT) #\S+(?: :(.*))?$/);
  if (!match) return null;
  const tags = parseTags(match[1]);
  if (match[2] === 'CLEARMSG') return tags['target-msg-id'] ? { kind: 'delete', msgId: tags['target-msg-id'] } : null;
  if (!match[3]) return { kind: 'clear' };
  const duration = Number(tags['ban-duration']) || 0;
  return { kind: duration ? 'timeout' : 'ban', login: match[3].trim().toLowerCase(), duration };
}

function scheduleReconnect(onForge) {
  if (stopped || reconnectTimer) return;
  console.warn(`[Chat] Desconectado. Tentando de novo em ${Math.round(reconnectDelay / 1000)}s...`);
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    connect(onForge);
  }, reconnectDelay);
  reconnectDelay = Math.min(reconnectDelay * 2, RECONNECT_MAX_MS);
}

function connect(onForge) {
  const { channel, botName } = config.twitchChat;
  const ws = new WebSocket(IRC_URL);
  socket = ws;

  ws.addEventListener('open', () => {
    ws.send('CAP REQ :twitch.tv/tags twitch.tv/commands');
    ws.send('PASS SCHMOOPIIE');
    ws.send(`NICK justinfan${Math.floor(10000 + Math.random() * 89999)}`);
    ws.send(`JOIN #${channel}`);
  });

  ws.addEventListener('message', (event) => {
    for (const line of String(event.data).split('\r\n')) {
      if (!line) continue;
      if (line.startsWith('PING')) {
        ws.send(line.replace('PING', 'PONG'));
      } else if (/ 366 /.test(line)) {
        reconnectDelay = RECONNECT_MIN_MS;
        console.log(`[Chat] Lendo o chat de #${channel} (forjas de ${botName}).`);
      } else if (/ RECONNECT/.test(line)) {
        ws.close();
      } else {
        const clear = parseClear(line);
        if (clear) { recordChatClear(clear); continue; }
        const notice = parseUserNotice(line);
        if (notice) { recordChatMessage(notice); continue; }
        const msg = parsePrivmsg(line);
        if (msg) recordChatMessage(msg);
        if (msg?.firstMsg && onFirstMessage && msg.nick !== botName) {
          Promise.resolve()
            .then(() => onFirstMessage(msg))
            .catch((error) => console.warn(`[Chat] Erro nas boas-vindas: ${error?.message ?? error}`));
        }
        if (msg && onPlay && msg.nick !== botName && /^\$jogar(\s|$)/i.test(msg.text.trim())) {
          Promise.resolve()
            .then(() => onPlay(msg))
            .catch((error) => console.warn(`[Chat] Erro no aviso do $jogar: ${error?.message ?? error}`));
        }
        // Comando no início, ou depois das menções que a Twitch põe numa resposta ("@fulano !cmd").
        if (msg && onCommand && /^(@\S+\s+)*!/.test(msg.text.trim())) {
    Promise.resolve()
      .then(() => onCommand(msg))
      .catch((error) => console.warn(`[Chat] Erro no comando: ${error?.message ?? error}`));
        }
        if (!msg || msg.nick !== botName) continue;
        const raidDrops = parseRaidDrops(msg.text);
        if (raidDrops) {
          const counted = raidDrops.filter(isCountedRaidDrop);
          console.log(`[Chat] Drops da raid: ${counted.length} de ${raidDrops.length} item(ns) contabilizados (Épico/Imortal/Arcano/Celestial).`);
          for (const raidDrop of counted) onDrop?.(raidDrop);
          continue;
        }
        const drop = parseDropMessage(msg.text);
        if (drop) {
          console.log(`[Chat] ${drop.title} ${drop.player} dropou ${drop.item} (${drop.rarity})`);
          onDrop?.(drop);
          continue;
        }
        const forge = parseForgeMessage(msg.text);
        if (forge) {
          console.log(`[Chat] ${forge.title} ${forge.player} conseguiu ${forge.item} (${forge.rarity})`);
          onForge?.(forge);
        } else if (/forja/i.test(msg.text)) {
          console.warn(`[Chat] Mensagem de forja fora do formato esperado: ${msg.text}`);
        }
      }
    }
  });

  ws.addEventListener('error', () => {});
  ws.addEventListener('close', () => {
    if (socket === ws) socket = null;
    scheduleReconnect(onForge);
  });
}

export function startTwitchChat(onForge, commandHandler = null, dropHandler = null, firstMessageHandler = null, playHandler = null) {
  if (!config.twitchChat) return;
  stopped = false;
  onCommand = commandHandler;
  onDrop = dropHandler;
  onFirstMessage = firstMessageHandler;
  onPlay = playHandler;
  connect(onForge);
}

export function stopTwitchChat() {
  stopped = true;
  clearTimeout(reconnectTimer);
  reconnectTimer = null;
  socket?.close();
}
