import fs from 'node:fs';
import path from 'node:path';
import dotenv from 'dotenv';

const KEY_LINE = /^\s*(#\s*)?([A-Z][A-Z0-9_]*)\s*=(.*)$/;
const SECRET_KEY = /PASSWORD|SENHA|TOKEN|SECRET/;
const SECRET_EXTRA = new Set();

// Variáveis lidas pelo próprio supervisor: mudar exige reiniciar o `npm start`.
export const SUPERVISOR_KEYS = new Set(['ADMIN_PORT', 'ADMIN_OFFSTREAM_PORT', 'ADMIN_REDE', 'ADMIN_SENHA']);

// Campos com editor próprio no admin (em vez de texto livre).
function widgetFor(key) {
  if (key.startsWith('COR_')) return { type: 'color' };
  return null;
}

const titleOf = (line) => {
  const text = line.replace(/^\s*#\s*/, '').trim();
  const cut = text.split(/[:(]|\.\s/)[0].replace(/\.$/, '').trim();
  return cut.length > 70 ? `${cut.slice(0, 67)}...` : cut;
};

// Lê o .env.example e monta os grupos de variáveis: cada bloco separado por
// linha em branco vira um grupo, com o comentário do bloco como ajuda.
export function readSchema(examplePath) {
  const lines = fs.existsSync(examplePath) ? fs.readFileSync(examplePath, 'utf8').split(/\r?\n/) : [];
  const groups = [];
  let group = null;
  const close = () => { if (group?.keys.length) groups.push(group); group = null; };
  const open = () => { group ??= { title: '', help: [], keys: [] }; return group; };

  for (const line of lines) {
    if (!line.trim()) { close(); continue; }
    const match = line.match(KEY_LINE);
    if (match) {
      const [, commented, key, rawExample] = match;
      const example = commented ? rawExample.trim() : (dotenv.parse(`${key}=${rawExample}`)[key] ?? '');
      const target = open();
      if (!target.keys.some((k) => k.key === key)) {
        target.keys.push({ key, example });
      }
      continue;
    }
    if (line.trimStart().startsWith('#')) {
      // Comentário depois de variáveis no mesmo bloco descreve as próximas: novo grupo.
      if (group?.keys.length) close();
      const target = open();
      if (!target.title) target.title = titleOf(line);
      target.help.push(line.replace(/^\s*#\s?/, ''));
    }
  }
  close();

  for (const g of groups) {
    g.title ||= g.keys[0].key;
    g.help = g.help.join('\n');
    for (const k of g.keys) {
      k.secret = SECRET_KEY.test(k.key) || SECRET_EXTRA.has(k.key);
      k.supervisor = SUPERVISOR_KEYS.has(k.key);
      const widget = widgetFor(k.key);
      if (widget) k.widget = widget;
    }
  }
  return groups;
}

export function readEnv(envPath) {
  return fs.existsSync(envPath) ? dotenv.parse(fs.readFileSync(envPath, 'utf8')) : {};
}

// Escolhe a forma de escrever o valor que o dotenv lê de volta idêntica.
export function encodeValue(key, value) {
  if (/[\r\n]/.test(value)) throw new Error(`${key}: o valor não pode ter quebra de linha`);
  for (const candidate of [value, `'${value}'`, `"${value}"`, `\`${value}\``]) {
    if (dotenv.parse(`${key}=${candidate}`)[key] === value) return candidate;
  }
  throw new Error(`${key}: valor com caracteres que o .env não consegue guardar`);
}

// Aplica as mudanças mantendo comentários e ordem. Valor vazio comenta a linha.
// Retorna as chaves que de fato mudaram.
export function writeEnv(envPath, updates) {
  const current = readEnv(envPath);
  const changed = Object.keys(updates).filter((key) => (current[key] ?? '') !== updates[key]);
  if (!changed.length) return [];

  const original = fs.existsSync(envPath) ? fs.readFileSync(envPath, 'utf8') : '';
  const eol = original.includes('\r\n') ? '\r\n' : '\n';
  const lines = original ? original.split(/\r?\n/) : [];
  const keyOf = (line) => line.match(KEY_LINE);

  for (const key of changed) {
    if (!/^[A-Z][A-Z0-9_]*$/.test(key)) throw new Error(`Nome de variável inválido: ${key}`);
    const value = updates[key];
    const newLine = value === '' ? `# ${key}=` : `${key}=${encodeValue(key, value)}`;
    const active = lines.findLastIndex((line) => { const m = keyOf(line); return m && m[2] === key && !m[1]; });
    if (active >= 0) {
      lines[active] = newLine;
    } else if (value !== '') {
      const commented = lines.findLastIndex((line) => keyOf(line)?.[2] === key);
      if (commented >= 0) {
        lines.splice(commented + 1, 0, newLine);
      } else {
        while (lines.length && lines.at(-1) === '') lines.pop();
        lines.push(newLine, '');
      }
    }
  }

  if (original) fs.copyFileSync(envPath, `${envPath}.bak`);
  const tmp = path.join(path.dirname(envPath), `.env.tmp-${process.pid}`);
  fs.writeFileSync(tmp, lines.join(eol), 'utf8');
  fs.renameSync(tmp, envPath);
  return changed;
}
