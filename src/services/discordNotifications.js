import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { config } from '../config/env.js';
import { saudacaoAleatoria } from './saudacaoAleatoria.js';
import { sendFromAllAccounts, sendFromAccounts } from './autoChat.js';
import { recordRaidFailures } from './raidPending.js';
import { watchRaid, markRaidSent, cancelRaidWatch, recordRaidMessages, handledRaidCodes } from './raidWatch.js';
import { waitForNewRaids, readDiscordWindow, findRaids } from './discordWindowReader.js';
import { whenRaidsEnd } from './raidState.js';

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
const COCOON_COOLDOWN_MS = config.tuning.cocoonCooldownMs;
const sentRaidCodes = new Set();

let db = null;
let lastCocoonAt = 0;
let timer = null;
let lastId = 0;
let lastError = '';

function decodeXml(text) {
  return text.replace(/&(#x[0-9a-f]+|#\d+|\w+);/gi, (whole, ent) => {
    if (ent[0] === '#') {
      const code = ent[1].toLowerCase() === 'x' ? parseInt(ent.slice(2), 16) : Number(ent.slice(1));
      return Number.isFinite(code) ? String.fromCodePoint(code) : whole;
    }
    return ENTITIES[ent.toLowerCase()] ?? whole;
  });
}

function toastTexts(payload) {
  const xml = Buffer.from(payload).toString('utf8');
  return [...xml.matchAll(/<text[^>]*>([\s\S]*?)<\/text>/g)]
    .map((m) => decodeXml(m[1]).replace(/[⁦-⁩]/g, '').trim());
}

function writeLog(line) {
  const file = config.discordNotifications.logFile;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.appendFileSync(file, `${line}\n`, 'utf8');
}

function handleRow(row) {
  const [title = '', ...rest] = toastTexts(row.p);
  const match = title.match(/^(.*?)\s*\(#([^,)]+)/);
  if (!match) return;
  const [, author, channel] = match;
  const channelLower = channel.toLowerCase();
  if (!config.discordNotifications.channels.some((name) => channelLower.includes(name))) return;

  const body = rest.join(' / ').replace(/\r?\n/g, ' / ');
  const when = new Date().toLocaleString('pt-BR');
  writeLog(`[${when}] #${channel.trim()} | ${author.trim()} | ${body}`);
  console.log(`[Discord Notificações] Capturada em #${channel.trim()} (${author.trim()})`);

  if (isCocoonNotice(body)) handleCocoon(when);
}

/** Casulo detectado (pela notificação ou pela janela): entra na raid. */
function handleCocoon(when, knownRaids = null) {
  const now = Date.now();
  if (now - lastCocoonAt < COCOON_COOLDOWN_MS) {
    writeLog(`[${when}]   casulo detectado (já tratado há pouco, ignorado)`);
    return;
  }
  lastCocoonAt = now;
  joinRaidFromWindow(when, knownRaids);
}

export function isCocoonNotice(text) {
  return /um\s+casulo\s+se\s+rompeu/i.test(text.replace(/[*_~`|]/g, ''));
}

let joiningRaid = false;
let jogarTimer = null;

/**
 * Volta as contas para o nosso chat com "$jogar" (uma vez por leva de raids) só DEPOIS que a
 * raid termina ("DROPS DA RAID!" ou o limite de leitura): desde a atualização do jogo, um
 * "$jogar" no nosso chat antes de a raid começar tira a conta do lobby. Espera ainda
 * RAID_JOGAR_ATRASO_MIN depois do fim.
 */
function scheduleJogar(when) {
  const jogar = config.raidWatch?.jogar;
  if (!jogar || !config.twitchChat || jogarTimer) return;
  writeLog(`[${when}]   raid: "${jogar.message}" em #${(config.autoChat?.channel || config.twitchChat.channel)} quando a raid terminar (+${Math.round(jogar.delayMs / 1000)}s com o fim confirmado, +${Math.round(jogar.unconfirmedDelayMs / 1000)}s sem)`);
  jogarTimer = 'aguardando';
  whenRaidsEnd().then(({ confirmed }) => {
    if (jogarTimer !== 'aguardando') return; // stop() no meio da espera
    const delayMs = confirmed ? jogar.delayMs : jogar.unconfirmedDelayMs;
    console.log(`[Discord Notificações] Raid terminou (${confirmed ? 'fim confirmado' : 'sem confirmação do fim'}): "${jogar.message}" daqui a ${Math.round(delayMs / 1000)}s.`);
    jogarTimer = setTimeout(sendJogar, delayMs);
  });
}

async function sendJogar() {
  jogarTimer = null;
  const jogar = config.raidWatch.jogar;
  const channel = config.autoChat?.channel || config.twitchChat.channel;
  const stamp = new Date().toLocaleString('pt-BR');
  const results = await sendFromAccounts(jogar.accounts, channel, jogar.message);
  for (const r of results) {
    writeLog(r.error
      ? `[${stamp}]   raid: ${r.login} falhou ao mandar "${jogar.message}" em #${channel} (${r.error})`
      : `[${stamp}]   raid: ${r.login} mandou "${jogar.message}" em #${channel}`);
  }
  const ok = results.filter((r) => !r.error).map((r) => r.login);
  console.log(`[Discord Notificações] ${ok.join(', ') || 'nenhuma conta'} mandou "${jogar.message}" em #${channel} (raid terminou).`);
}

/** "bom dia" / "boa tarde" / "boa noite" conforme o horário local. */
export function greetingForNow(date = new Date()) {
  const hour = date.getHours();
  if (hour >= 5 && hour < 12) return 'bom dia';
  if (hour >= 12 && hour < 18) return 'boa tarde';
  return 'boa noite';
}

/** "dia" / "tarde" / "noite" conforme o horário local. */
export function periodForNow(date = new Date()) {
  return greetingForNow(date).split(' ')[1];
}

/**
 * Saudação da conta: a de DISCORD_RAID_SAUDACAO_CONTAS ou a geral. {frase} = frase aleatória do
 * período + emote aleatório, sem repetir a combinação no dia (saudacoes.json e
 * emotes_twitch_globals.json); sem as listas, vira "{saudacao} HeyGuys".
 */
export function greetingFor(login, join, live, date = new Date()) {
  const template = join.greetingByAccount?.[String(login ?? '').toLowerCase()] ?? join.greeting;
  return template
    .replace(/\{frase\}/g, () => saudacaoAleatoria(date) ?? `${greetingForNow(date)} HeyGuys`)
    .replaceAll('{saudacao}', greetingForNow(date))
    .replaceAll('{periodo}', periodForNow(date))
    .replaceAll('{live}', live);
}

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function logSends(when, code, channel, text, results) {
  for (const r of results) {
    writeLog(r.error
      ? `[${when}]   raid ${code}: conta ${r.index + 1}${r.login ? ` (${r.login})` : ''} falhou ao enviar "${r.text ?? text}" em #${channel} (${r.error})`
      : `[${when}]   raid ${code}: ${r.login} enviou "${r.text ?? text}" em #${channel}`);
  }
}

/**
 * Lê o código da raid na janela do Discord. Todas as contas automáticas mandam
 * primeiro uma saudação no chat da raid (teste: quem falhar precisa seguir o canal
 * e vai para "Raids pendentes" no admin); depois da espera, as contas que
 * conseguiram mandam "$raid <código>".
 */
async function joinRaidFromWindow(when, knownRaids = null) {
  const join = config.discordNotifications.raidJoin;
  if (!join || joiningRaid) return;
  if (!config.autoChat) {
    writeLog(`[${when}]   raid: contas automáticas não configuradas, ninguém entrou`);
    return;
  }
  joiningRaid = true;
  try {
    const raids = knownRaids?.length ? knownRaids : await waitForNewRaids({
      ignore: sentRaidCodes,
      timeoutMs: join.readTimeoutMs,
      onError: (error) => writeLog(`[${when}]   raid: leitura da janela do Discord falhou (${error.message})`),
    });
    if (!raids.length) {
      writeLog(`[${when}]   raid: código não encontrado na janela do Discord em ${Math.round(join.readTimeoutMs / 1000)}s`);
      return;
    }

    const plans = raids.map((raid) => {
      sentRaidCodes.add(raid.code);
      return {
        raid,
        channel: join.channel || raid.channel,
        text: join.message.replaceAll('{codigo}', raid.code).replaceAll('{live}', raid.channel),
        greetFailures: [],
        allowed: null, // null = todas as contas
      };
    });

    // A raid aparece no admin já na captura (aguardando o "$raid"); o chat da live
    // começa a ser lido agora, para não perder nada durante a saudação e a espera.
    await Promise.all(plans.map((plan) => watchRaid({ channel: plan.channel, code: plan.raid.code, sent: false })
      .catch((error) => console.warn(`[Discord Notificações] Não foi possível ler o chat da raid: ${error.message}`))));
    const keepMessages = (plan, results) => recordRaidMessages({ channel: plan.channel, code: plan.raid.code }, results)
      .catch((error) => console.warn(`[Discord Notificações] Não foi possível guardar as mensagens da raid: ${error.message}`));

    // 1) Saudação de teste em cada chat de raid.
    if (join.greeting) {
      for (const plan of plans) {
        const greeting = (login) => greetingFor(login, join, plan.raid.channel);
        const results = await sendFromAllAccounts(plan.channel, greeting);
        logSends(when, plan.raid.code, plan.channel, join.greeting, results);
        await keepMessages(plan, results);
        plan.greetFailures = results.filter((r) => r.error);
        plan.allowed = results.filter((r) => !r.error).map((r) => r.index);
      }
      if (join.delayMs > 0) {
        writeLog(`[${when}]   raid ${raids.map((r) => r.code).join(', ')}: "$raid" daqui a ${Math.round(join.delayMs / 1000)}s`);
        await wait(join.delayMs);
      }
    }

    // 2) "$raid <código>" só pelas contas que passaram no teste.
    scheduleJogar(when);
    for (const plan of plans) {
      const { raid, channel, text } = plan;
      let results = [];
      if (plan.allowed && !plan.allowed.length) {
        writeLog(`[${when}]   raid ${raid.code}: nenhuma conta conseguiu falar em #${channel}; "${text}" não enviado (veja Raids pendentes no admin)`);
      } else {
        results = await sendFromAllAccounts(channel, text, 1000, plan.allowed);
        logSends(when, raid.code, channel, text, results);
        await keepMessages(plan, results);
      }
      const sent = results.some((r) => !r.error);
      await (sent ? markRaidSent({ channel, code: raid.code }) : cancelRaidWatch({ channel, code: raid.code }, 'sem-acesso'))
        .catch((error) => console.warn(`[Discord Notificações] Não foi possível atualizar o histórico da raid: ${error.message}`));
      // Quem falhou na saudação ou no "$raid" fica pendente, com o "$raid" para reenviar.
      await recordRaidFailures({ channel, code: raid.code, text }, [...(plan.greetFailures ?? []), ...results])
        .catch((error) => console.warn(`[Discord Notificações] Não foi possível registrar a raid pendente: ${error.message}`));
      const ok = results.filter((r) => !r.error).map((r) => r.login);
      console.log(`[Discord Notificações] Raid ${raid.code}: ${ok.join(', ') || 'nenhuma conta'} enviou "${text}" em #${channel}.`);
    }
  } finally {
    joiningRaid = false;
  }
}

// Reserva: o Discord não gera notificação do canal que está aberto/focado, então
// a janela também é lida de tempos em tempos. Códigos já visíveis na primeira
// leitura só são memorizados (não disparam nada).
const seenWindowCodes = new Set();
let windowTimer = null;
let windowSeeded = false;
let windowReading = false;
let lastWindowError = '';

export async function pollWindow({ read = readDiscordWindow } = {}) {
  if (windowReading || joiningRaid) return;
  windowReading = true;
  try {
    const raids = findRaids(await read());
    lastWindowError = '';
    const fresh = raids.filter((r) => !seenWindowCodes.has(r.code) && !sentRaidCodes.has(r.code));
    for (const r of raids) seenWindowCodes.add(r.code);
    if (!windowSeeded) {
      windowSeeded = true;
      return;
    }
    if (!fresh.length) return;
    const when = new Date().toLocaleString('pt-BR');
    const list = fresh.map((r) => `$raid ${r.code} (live ${r.channel})`).join(', ');
    writeLog(`[${when}] janela do Discord | raid nova sem notificação: ${list}`);
    console.log(`[Discord Notificações] Raid vista na janela do Discord: ${list}`);
    handleCocoon(when, fresh);
  } catch (error) {
    const message = error.message || String(error);
    if (message !== lastWindowError) console.warn(`[Discord Notificações] Leitura da janela do Discord falhou: ${message}`);
    lastWindowError = message;
  } finally {
    windowReading = false;
  }
}

function poll() {
  try {
    const rows = db.prepare(
      "select n.Id as id, n.Payload as p from Notification n join NotificationHandler h on h.RecordId = n.HandlerId"
      + " where n.Id > ? and h.PrimaryId like '%Discord%' order by n.Id",
    ).all(lastId);
    for (const row of rows) {
      lastId = Math.max(lastId, row.id);
      handleRow(row);
    }
    lastError = '';
  } catch (error) {
    if (error.message !== lastError) console.error(`[Discord Notificações] Falha ao ler notificações: ${error.message}`);
    lastError = error.message;
  }
}

export function startDiscordNotifications() {
  if (!config.discordNotifications) return;
  // Raids já enviadas antes de um reinício não são saudadas/enviadas de novo.
  handledRaidCodes()
    .then((codes) => { for (const code of codes) sentRaidCodes.add(code); })
    .catch((error) => console.warn(`[Discord Notificações] Não foi possível ler o histórico de raids: ${error.message}`));
  if (process.platform !== 'win32' || !process.env.LOCALAPPDATA) {
    console.warn('[Discord Notificações] Só funciona no Windows; desativado.');
    return;
  }
  const dbPath = path.join(process.env.LOCALAPPDATA, 'Microsoft', 'Windows', 'Notifications', 'wpndatabase.db');
  if (!fs.existsSync(dbPath)) {
    console.warn('[Discord Notificações] Banco de notificações do Windows não encontrado; desativado.');
    return;
  }
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    lastId = db.prepare('select coalesce(max(Id), 0) as m from Notification').get().m;
  } catch (error) {
    console.error(`[Discord Notificações] Não foi possível abrir o banco de notificações: ${error.message}`);
    db = null;
    return;
  }
  timer = setInterval(poll, config.discordNotifications.intervalMs);
  const windowMs = config.discordNotifications.windowPollMs;
  if (windowMs > 0 && config.discordNotifications.raidJoin) {
    pollWindow();
    windowTimer = setInterval(pollWindow, windowMs);
    console.log(`[Discord Notificações] Lendo também a janela do Discord a cada ${Math.round(windowMs / 1000)}s`);
  }
  console.log(`[Discord Notificações] Vigiando #${config.discordNotifications.channels.join(', #')}; log em ${config.discordNotifications.logFile}`);
}

export function stopDiscordNotifications() {
  clearInterval(timer);
  timer = null;
  clearInterval(windowTimer);
  windowTimer = null;
  if (typeof jogarTimer !== 'string') clearTimeout(jogarTimer);
  jogarTimer = null;
  try { db?.close(); } catch {}
  db = null;
}
