import path from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';

const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

function resolveProjectPath(value) {
  const raw = value?.trim().replace(/[\\/]+$/, '');
  if (!raw) return '';
  const isAbsolute = /^[a-zA-Z]:[\\/]/.test(raw) || /^[\\/]{2}/.test(raw)
    || (process.platform !== 'win32' && raw.startsWith('/'));
  const full = isAbsolute ? raw : path.join(PROJECT_ROOT, raw.replace(/^[\\/]+/, ''));
  return full.replace(/\\/g, '/');
}

// Valor do .env quando é um número válido >= min, senão o padrão.
function envNumber(name, fallback, min = 0) {
  const raw = process.env[name]?.trim();
  const value = raw ? Number(raw) : NaN;
  return Number.isFinite(value) && value >= min ? value : fallback;
}

const isOff = (value) => /^(off|0|false|nao|não)$/i.test(value ?? '');

// O .env vence as variáveis de ambiente do sistema/pm2: o que o admin grava é o que vale.
dotenv.config({ quiet: true, override: true });

export const config = {
  tuning: {
    cocoonCooldownMs: envNumber('DISCORD_CASULO_COOLDOWN_S', 60, 0) * 1000,
    // Raridades contadas nos drops de raid (usado só pelo parser de chat; aqui não há overlay).
    raidRarities: new Set(['epico', 'imortal', 'arcano', 'celestial']),
  },
};

// Canal de destino: onde vão o $jogar automático e o $jogar pós-raid.
const twitchChannel = (process.env.TWITCH_CANAL?.trim() || '').replace(/^#/, '').toLowerCase();
config.twitchChat = twitchChannel
  ? { channel: twitchChannel, botName: (process.env.TWITCH_BOT?.trim() || 'RiftStreamBot').toLowerCase() }
  : null;

const splitTokens = (value) => (value || '').split(',').map((token) => token.trim().replace(/^oauth:/i, ''));
const autoAccess = splitTokens(process.env.TWITCH_AUTO_TOKENS);
const autoRefresh = splitTokens(process.env.TWITCH_AUTO_REFRESH_TOKENS);
const autoAccounts = Array.from({ length: Math.max(autoAccess.length, autoRefresh.length) }, (_, i) => ({
  access: autoAccess[i] || '',
  refresh: autoRefresh[i] || '',
})).filter((account) => account.access || account.refresh);
config.autoChat = autoAccounts.length && twitchChannel
  ? {
      accounts: autoAccounts,
      message: process.env.TWITCH_AUTO_MENSAGEM?.trim() || '$jogar',
      intervalMs: Math.max(1, Number(process.env.TWITCH_AUTO_INTERVALO_MIN) || 60) * 60000,
      staggerMs: Math.max(0, Number(process.env.TWITCH_AUTO_ATRASO_S) || 5) * 1000,
      channel: twitchChannel,
    }
  : null;

const notifSetting = process.env.DISCORD_NOTIF_CANAIS?.trim() ?? 'eventos,chat-geral';
const notifChannels = isOff(notifSetting)
  ? []
  : notifSetting.split(',').map((name) => name.trim().replace(/^#/, '').toLowerCase()).filter(Boolean);
config.discordNotifications = notifChannels.length
  ? {
      channels: notifChannels,
      logFile: resolveProjectPath(process.env.DISCORD_NOTIF_LOG) || resolveProjectPath('logs/discord-notificacoes.log'),
      intervalMs: 2000,
      windowPollMs: envNumber('DISCORD_LER_JANELA_S', 20, 0) * 1000,
      raidJoin: isOff(process.env.DISCORD_RAID_ENTRAR?.trim())
        ? null
        : {
            message: process.env.DISCORD_RAID_ENTRAR?.trim() || '$raid {codigo}',
            channel: (process.env.DISCORD_RAID_ENTRAR_CANAL?.trim() || '').replace(/^#/, '').toLowerCase(),
            readTimeoutMs: envNumber('DISCORD_RAID_LEITURA_S', 60, 5) * 1000,
            greeting: isOff(process.env.DISCORD_RAID_SAUDACAO?.trim())
              ? ''
              : process.env.DISCORD_RAID_SAUDACAO?.trim() || '{saudacao} HeyGuys',
            // "login=texto;login2=texto": saudação própria de cada conta (as outras usam a geral).
            greetingByAccount: Object.fromEntries((process.env.DISCORD_RAID_SAUDACAO_CONTAS ?? '')
              .split(';').map((pair) => pair.split('='))
              .filter(([login, ...text]) => login?.trim() && text.join('=').trim())
              .map(([login, ...text]) => [login.trim().replace(/^@/, '').toLowerCase(), text.join('=').trim()])),
            delayMs: envNumber('DISCORD_RAID_ESPERA_S', 45, 0) * 1000,
          },
    }
  : null;

// Raids de outros canais: lê o chat da live até o "DROPS DA RAID!" (no máximo
// RAID_LEITURA_LIMITE_MIN) e, depois que ela termina, manda "$jogar"
// no canal de destino pelas contas de RAID_JOGAR_CONTAS.
config.raidWatch = {
  limitMs: envNumber('RAID_LEITURA_LIMITE_MIN', 25, 1) * 60000,
  settleMs: 15000,
  jogar: isOff(process.env.RAID_JOGAR_ATRASO_MIN?.trim())
    ? null
    : {
        // Espera depois do fim confirmado ("DROPS DA RAID!") e depois de um fim sem
        // confirmação (limite de leitura sem drops, leitura cancelada).
        delayMs: envNumber('RAID_JOGAR_ATRASO_MIN', 0.5, 0.1) * 60000,
        unconfirmedDelayMs: envNumber('RAID_JOGAR_ATRASO_SEM_CONFIRMACAO_MIN', 0.5, 0.1) * 60000,
        message: process.env.RAID_JOGAR_MENSAGEM?.trim() || '$jogar',
        accounts: (process.env.RAID_JOGAR_CONTAS?.trim() || 'correabrunoo,botchedaro')
          .split(',').map((login) => login.trim().replace(/^@/, '').toLowerCase()).filter(Boolean),
      },
};

if (!config.twitchChat) console.warn('Aviso: TWITCH_CANAL vazio: nada será enviado. Defina o canal de destino no admin.');
else if (!config.autoChat) console.warn('Aviso: TWITCH_AUTO_TOKENS vazio: nenhuma conta para enviar mensagens.');
