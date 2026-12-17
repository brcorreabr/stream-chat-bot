// Prefixa cada linha de log (console.log/info/warn/error/debug) com a data e hora local,
// ex.: "[2026-12-16 20:45:33] [Raid externa] ...". Importe primeiro no ponto de entrada.
const PATCHED = Symbol.for('obs-json-bridge.logTime');
const pad = (n) => String(n).padStart(2, '0');

export function timestamp(date = new Date()) {
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} `
    + `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

export function stamp(line) {
  return `[${timestamp()}] ${line}`;
}

if (!console[PATCHED]) {
  console[PATCHED] = true;
  for (const method of ['log', 'info', 'warn', 'error', 'debug']) {
    const original = console[method].bind(console);
    console[method] = (...args) => {
      // Mantém os especificadores de formato (%s, %d...) quando o 1º argumento é texto.
      if (typeof args[0] === 'string') args[0] = stamp(args[0]);
      else args.unshift(`[${timestamp()}]`);
      original(...args);
    };
  }
}
