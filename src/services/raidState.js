// Raids de outros canais em andamento (as contas mandaram ou vão mandar "$raid" e a leitura
// do chat da raid ainda não terminou). Desde a atualização do jogo, um "$jogar" no nosso chat
// tira a conta do lobby da raid; quem manda "$jogar" espera aqui a raid acabar.
// Módulo sem dependências para o autoChat poder usar sem importar o raidWatch (que importa o autoChat).
const inProgress = new Set();
let waiters = [];

export function setRaidInProgress(key, active) {
  if (active) inProgress.add(key);
  else inProgress.delete(key);
  if (!inProgress.size && waiters.length) {
    const done = waiters;
    waiters = [];
    for (const resolve of done) resolve();
  }
}

export function raidInProgress() {
  return inProgress.size > 0;
}

/** Resolve quando não houver mais raid em andamento (na hora, se já não houver). */
export function whenRaidsEnd() {
  return inProgress.size ? new Promise((resolve) => waiters.push(resolve)) : Promise.resolve();
}
