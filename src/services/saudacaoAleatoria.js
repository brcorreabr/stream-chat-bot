import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Saudação aleatória da raid ({frase} em DISCORD_RAID_SAUDACAO): uma frase de saudacoes.json do
 * período (bom_dia / boa_tarde / boa_noite) + um emote de emotes_twitch_globals.json. A mesma
 * combinação frase + emote não se repete no mesmo dia; as já usadas ficam em
 * data/saudacoes-usadas.json, para valer também depois de um reinício. Os JSON são lidos a cada
 * saudação: dá para editar as listas sem reiniciar.
 */
const RAIZ = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const ARQ_FRASES = path.join(RAIZ, 'saudacoes.json');
const ARQ_EMOTES = path.join(RAIZ, 'emotes_twitch_globals.json');
const ARQ_USADAS = path.join(RAIZ, 'data', 'saudacoes-usadas.json');

const lerJson = (arquivo, padrao) => {
  try { return JSON.parse(fs.readFileSync(arquivo, 'utf8')); } catch { return padrao; }
};
const limpar = (lista) => [...new Set((Array.isArray(lista) ? lista : []).map((t) => String(t).trim()).filter(Boolean))];

/** Chave do período em saudacoes.json conforme o horário local (mesmas faixas de greetingForNow). */
export function periodoDaSaudacao(date = new Date()) {
  const hora = date.getHours();
  if (hora >= 5 && hora < 12) return 'bom_dia';
  if (hora >= 12 && hora < 18) return 'boa_tarde';
  return 'boa_noite';
}

const diaLocal = (date) => [date.getFullYear(), date.getMonth() + 1, date.getDate()]
  .map((n) => String(n).padStart(2, '0')).join('-');

/** "Frase Emote" ainda não usada hoje, ou null se as listas não existirem / estiverem vazias. */
export function saudacaoAleatoria(date = new Date(), sortear = Math.random) {
  const frases = limpar(lerJson(ARQ_FRASES, {})[periodoDaSaudacao(date)]);
  const emotes = limpar(Object.values(lerJson(ARQ_EMOTES, {})).flat());
  if (!frases.length || !emotes.length) return null;

  const dia = diaLocal(date);
  const salvo = lerJson(ARQ_USADAS, {});
  let usadas = new Set(salvo.dia === dia && Array.isArray(salvo.usadas) ? salvo.usadas : []);
  const todas = frases.flatMap((f) => emotes.map((e) => `${f} ${e}`));
  let livres = todas.filter((c) => !usadas.has(c));
  if (!livres.length) {
    console.warn(`[Saudação] Todas as ${todas.length} combinações do período já saíram hoje; recomeçando.`);
    usadas = new Set([...usadas].filter((c) => !todas.includes(c)));
    livres = todas;
  }
  const escolhida = livres[Math.floor(sortear() * livres.length)];
  usadas.add(escolhida);
  try {
    fs.mkdirSync(path.dirname(ARQ_USADAS), { recursive: true });
    fs.writeFileSync(ARQ_USADAS, JSON.stringify({ dia, usadas: [...usadas] }, null, 2));
  } catch (error) {
    console.warn(`[Saudação] Não foi possível guardar as combinações usadas: ${error.message}`);
  }
  return escolhida;
}
