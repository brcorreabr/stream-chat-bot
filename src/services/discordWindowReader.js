import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const SCRIPT = fileURLToPath(new URL('./discordWindow.ps1', import.meta.url));
const EXIT_REASONS = { 2: 'janela do Discord não encontrada (aberta e não minimizada?)', 3: 'lista de mensagens não encontrada na janela do Discord' };
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Lê o texto das mensagens visíveis na janela do Discord (UI Automation, só leitura). */
export function readDiscordWindow() {
  return new Promise((resolve, reject) => {
    execFile(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', SCRIPT],
      { encoding: 'utf8', timeout: 30000, windowsHide: true, maxBuffer: 8 * 1024 * 1024 },
      (error, stdout) => {
        if (error) reject(new Error(EXIT_REASONS[error.code] || error.message.split('\n')[0]));
        else resolve(stdout);
      },
    );
  });
}

/** Todas as raids (canal + código) citadas no texto, na ordem em que aparecem. */
export function findRaids(text) {
  const clean = String(text).replace(/[*~`|]/g, '');
  const raids = [];
  for (const m of clean.matchAll(/na live de\s+@?([A-Za-z0-9_]{3,25})[\s\S]*?\$raid\s+(\d+)/gi)) {
    if (!raids.some((raid) => raid.code === m[2])) raids.push({ channel: m[1].toLowerCase(), code: m[2] });
  }
  return raids;
}

/**
 * Lê a janela do Discord até aparecer uma raid cujo código não esteja em `ignore`.
 * Devolve as raids novas, ou [] se o tempo acabar.
 */
export async function waitForNewRaids({ ignore, timeoutMs, retryMs = 3000, read = readDiscordWindow, onError }) {
  const deadline = Date.now() + timeoutMs;
  let lastError = '';
  for (;;) {
    try {
      const fresh = findRaids(await read()).filter((raid) => !ignore.has(raid.code));
      if (fresh.length) return fresh;
    } catch (error) {
      if (error.message !== lastError) onError?.(error);
      lastError = error.message;
    }
    if (Date.now() + retryMs > deadline) return [];
    await wait(retryMs);
  }
}
