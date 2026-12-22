// Raids de outros canais em andamento (as contas mandaram ou vão mandar "$raid" e a leitura
// do chat da raid ainda não terminou). Desde a atualização do jogo, um "$jogar" no nosso chat
// tira a conta do lobby da raid; quem manda "$jogar" espera aqui a raid acabar.
// Módulo sem dependências para o autoChat poder usar sem importar o raidWatch (que importa o autoChat).
const inProgress = new Set();
let waiters = [];
// Todas as raids que terminaram desde a última vez que a lista esvaziou tiveram o fim
// confirmado ("DROPS DA RAID!" lido)? Fim pelo limite de leitura ou cancelado não conta.
let allConfirmed = true;

export function setRaidInProgress(key, active, { confirmed = false } = {}) {
  if (active) inProgress.add(key);
  else if (inProgress.delete(key) && !confirmed) allConfirmed = false;
  if (!inProgress.size) {
    const done = waiters;
    const result = { confirmed: allConfirmed };
    waiters = [];
    allConfirmed = true;
    for (const resolve of done) resolve(result);
  }
}

export function raidInProgress() {
  return inProgress.size > 0;
}

/**
 * Resolve quando não houver mais raid em andamento (na hora, se já não houver), com
 * { confirmed }: true só se todas as raids que acabaram tiveram o fim confirmado.
 */
export function whenRaidsEnd() {
  return inProgress.size
    ? new Promise((resolve) => waiters.push(resolve))
    : Promise.resolve({ confirmed: false });
}
