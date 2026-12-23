// RiftStream Chat Bot: "$jogar" automático no canal de destino (TWITCH_CANAL), leitura do Discord
// (notificações + janela) com entrada nas raids e "$jogar" depois da raid.
// Uso: npm start (com admin) ou npm run bot (sem admin).
import './config/logTime.js';

const { config } = await import('./config/env.js');
const { startAutoChat, stopAutoChat, sendJogarNow } = await import('./services/autoChat.js');
const { startDiscordNotifications, stopDiscordNotifications } = await import('./services/discordNotifications.js');
const { startRaidPending } = await import('./services/raidPending.js');
const { startRaidWatch, stopRaidWatch } = await import('./services/raidWatch.js');

let shuttingDown = false;

function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`\nRecebido ${signal}. Encerrando...`);
  stopAutoChat();
  stopDiscordNotifications();
  stopRaidWatch();
  process.exit(0);
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('unhandledRejection', (reason) => console.error(`[Bot] Promise rejeitada sem tratamento: ${reason?.stack ?? reason}`));
process.on('uncaughtException', (error) => console.error(`[Bot] Exceção não capturada: ${error?.stack ?? error}`));

console.log(`Iniciando RiftStream Chat Bot (canal de destino: ${config.twitchChat ? '#' + config.twitchChat.channel : 'nenhum'})...`);
if (!config.autoChat) console.warn('[Bot] Sem $jogar automático (precisa de TWITCH_CANAL e TWITCH_AUTO_TOKENS).');
if (!config.discordNotifications) console.warn('[Bot] Leitura do Discord desligada no .env.');

if (process.send) {
  process.on('message', (message) => { if (message?.type === 'shutdown') shutdown('admin'); });
  // Botão "Mandar $jogar" do admin.
  process.on('message', async (message) => {
    if (message?.type !== 'jogarNow') return;
    const reply = (body) => process.connected && process.send({ type: 'raidActionResult', reqId: message.reqId, ...body });
    try { reply({ ok: true, ...(await sendJogarNow()) }); }
    catch (error) { reply({ ok: false, error: error.message }); }
  });
  process.on('disconnect', () => shutdown('supervisor desconectado'));
  startRaidPending().catch((error) => console.warn(`[Raids pendentes] Falha ao iniciar: ${error.message}`));
}
startRaidWatch().catch((error) => console.warn(`[Raid externa] Falha ao iniciar: ${error.message}`));

await startAutoChat();
startDiscordNotifications();
