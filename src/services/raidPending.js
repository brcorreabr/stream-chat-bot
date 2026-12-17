// Raids em que alguma conta automática não conseguiu mandar o "$raid <código>"
// (normalmente porque o chat da live é só para seguidores). Ficam salvas em
// data/raids-pendentes.json, aparecem no admin e podem ser reenviadas de lá.
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { sendFromAllAccounts } from './autoChat.js';

const DATA_DIR = new URL('../../data/', import.meta.url);
const FILE = new URL('raids-pendentes.json', DATA_DIR);
const MAX_ENTRIES = 20;

let pending = [];
let loaded = false;
let busy = false;

const isFollowersOnly = (twitchId) => String(twitchId ?? '').startsWith('msg_followersonly');

async function load() {
  if (loaded) return;
  loaded = true;
  try {
    const saved = JSON.parse(await readFile(FILE, 'utf8'));
    if (Array.isArray(saved)) pending = saved;
  } catch {
    pending = [];
  }
}

async function save() {
  await mkdir(DATA_DIR, { recursive: true });
  await writeFile(FILE, JSON.stringify(pending, null, 2));
}

/** Avisa o supervisor (admin) da lista atual, quando roda sob ele. */
function publish() {
  if (process.send && process.connected) process.send({ type: 'raids', list: pending });
}

async function commit() {
  await save().catch((error) => console.warn(`[Raids pendentes] Não foi possível gravar: ${error.message}`));
  publish();
}

function failedAccounts(results) {
  return results.filter((r) => r.error).map((r) => ({
    index: r.index,
    login: r.login ?? null,
    error: r.error,
    followersOnly: isFollowersOnly(r.twitchId),
  }));
}

/** Guarda as contas que falharam num envio de raid (não faz nada se todas enviaram). */
export async function recordRaidFailures({ channel, code, text }, results) {
  await load();
  const accounts = failedAccounts(results);
  if (!accounts.length) return;
  pending = pending.filter((entry) => !(entry.channel === channel && entry.code === code));
  pending.unshift({ id: `${Date.now().toString(36)}-${code}`, channel, code, text, createdAt: new Date().toISOString(), accounts });
  pending = pending.slice(0, MAX_ENTRIES);
  await commit();
}

/** Reenvia a mensagem só pelas contas que falharam; o que der certo sai da lista. */
export async function retryRaid(id) {
  await load();
  const entry = pending.find((e) => e.id === id);
  if (!entry) throw new Error('raid não encontrada (já foi resolvida ou descartada)');
  if (busy) throw new Error('já há um reenvio em andamento');
  busy = true;
  try {
    const results = await sendFromAllAccounts(entry.channel, entry.text, 1000, entry.accounts.map((a) => a.index));
    entry.accounts = failedAccounts(results);
    if (!entry.accounts.length) pending = pending.filter((e) => e !== entry);
    await commit();
    return results.map(({ index, login, error }) => ({ index, login, error: error ?? null }));
  } finally {
    busy = false;
  }
}

export async function dismissRaid(id) {
  await load();
  pending = pending.filter((e) => e.id !== id);
  await commit();
}

/** Liga o IPC com o supervisor: manda a lista inicial e atende reenviar/descartar. */
export async function startRaidPending() {
  await load();
  if (!process.send) return;
  publish();
  process.on('message', async (message) => {
    if (message?.type !== 'raidAction') return;
    const { reqId, action, id } = message;
    const reply = (body) => process.connected && process.send({ type: 'raidActionResult', reqId, ...body });
    try {
      if (action === 'retry') reply({ ok: true, results: await retryRaid(id) });
      else if (action === 'dismiss') { await dismissRaid(id); reply({ ok: true }); }
      else reply({ ok: false, error: 'ação desconhecida' });
    } catch (error) {
      reply({ ok: false, error: error.message });
    }
  });
}
