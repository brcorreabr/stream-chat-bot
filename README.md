# Stream Chat Bot

Bot de chat da Twitch. Ele faz três coisas:

- **`$jogar` periódico:** as contas configuradas mandam `$jogar` no chat de destino (`TWITCH_CANAL`)
  a cada `TWITCH_AUTO_INTERVALO_MIN` minutos.
- **Entrada em raids:** lê o Discord (notificações do Windows e a janela do app). Quando aparece um
  casulo ou uma raid nova, pega o código, manda uma saudação no chat da live da raid e depois
  `$raid <código>`.
- **Volta para o nosso chat:** lê o chat da live da raid até a lista de drops. Quando a raid acaba,
  manda `$jogar` no `TWITCH_CANAL`.

Tudo é configurado no `.env`, que também pode ser editado no admin.

## Requisitos

- Node.js 26.15.0 (`.nvmrc`)
- Windows, para a leitura do Discord: o app aberto no canal de eventos (não minimizado) e com as
  notificações ligadas
- Tokens da Twitch com escopo `chat:edit`, gerados em https://twitchtokengenerator.com logado em
  cada conta, e os refresh tokens, para renovação automática

## Instalação

```bash
npm install
cp .env.example .env   # e preencha TWITCH_CANAL, TWITCH_AUTO_TOKENS e TWITCH_AUTO_REFRESH_TOKENS
```

As opções estão explicadas no próprio `.env.example`. O `.env` tem prioridade sobre as variáveis de
ambiente do sistema e do pm2.

## Execução

```bash
npm start              # supervisor + admin + bot
npm run bot            # só o bot, sem o admin
```

Com pm2:

```bash
pm2 start ecosystem.config.cjs
pm2 save
```

Se o pm2 foi iniciado num terminal de debug do VS Code, ele guarda o `NODE_OPTIONS` do debugger e o
bot fica "online" sem iniciar. Para corrigir:

```bash
NODE_OPTIONS= pm2 restart stream-chat-bot --update-env
pm2 save
```

## Como funciona a raid

1. Um "UM CASULO SE ROMPEU!" no Discord, ou uma raid nova na janela, dispara a entrada. Ela acontece
   no máximo uma vez a cada `DISCORD_CASULO_COOLDOWN_S` segundos.
2. O código é lido na janela do Discord. Todas as contas mandam a saudação (`DISCORD_RAID_SAUDACAO`) no
   chat da live da raid. Por padrão é uma frase aleatória de `saudacoes.json` (do período do dia) com um
   emote aleatório de `emotes_twitch_globals.json`; a mesma combinação não se repete no dia. Uma conta que não consegue falar ali (por exemplo, chat só para seguidores)
   vai para **Raids pendentes** no admin.
3. Depois de `DISCORD_RAID_ESPERA_S` segundos, as contas que falaram mandam `$raid <código>`.
4. O chat da live é lido até "DROPS DA RAID!" ou até `RAID_LEITURA_LIMITE_MIN` minutos. Os drops vão
   para **Raids de outros canais** no admin.
5. Enquanto alguma raid está em andamento, nenhum `$jogar` sai no nosso chat, nem o periódico,
   porque ele tiraria a conta do lobby da raid.
6. Quando a raid acaba, as contas de `RAID_JOGAR_CONTAS` mandam `$jogar` no `TWITCH_CANAL`:
   - `RAID_JOGAR_ATRASO_MIN` minutos depois (padrão 0.5 = 30s), se o fim foi confirmado (os drops foram lidos);
   - `RAID_JOGAR_ATRASO_SEM_CONFIRMACAO_MIN` minutos depois (padrão 0.5 = 30s), se a leitura chegou ao limite sem drops
     ou foi cancelada.

Se a conexão com o chat cair antes do envio, o bot tenta de novo até 3 vezes.

## Admin

O admin fica em http://127.0.0.1:8792. Ele edita o `.env` (salvar reinicia o bot) e mostra:

- os logs;
- as raids pendentes, com o `$raid` para reenviar;
- as raids de outros canais.

Para abrir na rede local (celular, outro PC), use `ADMIN_REDE=on` com um `ADMIN_SENHA` de 8 ou mais
caracteres e libere a porta no firewall do Windows. Mudar `ADMIN_PORT`, `ADMIN_REDE` ou `ADMIN_SENHA`
exige reiniciar o `npm start`.


## Arquivos gerados

| Arquivo | Conteúdo |
|---|---|
| `data/auto-chat.json` | Tokens renovados e o horário do último `$jogar`, usado para calcular o próximo. Não apague: os tokens renovados se perdem. Para o próximo envio sair logo ao iniciar, pare o bot e zere `lastSent` e `lastSentBy` (`{}`). |
| `data/raids-pendentes.json`, `data/raids-historico.json` | Estado das raids. |
| `logs/discord-notificacoes.log` | Notificações lidas do Discord e o que foi enviado em cada raid. |
| `.env.bak` | Cópia do `.env` anterior, feita a cada vez que o admin salva. |

## Estrutura

```
src/
  supervisor.js             admin + inicia e reinicia o bot
  index.js                  bot
  config/env.js             leitura do .env
  admin/                    página do admin e gravação do .env
  services/
    autoChat.js             envio pelas contas (com renovação de token e nova tentativa)
    discordNotifications.js leitura do Discord e entrada na raid
    discordWindow*.         leitura da janela do Discord (UI Automation)
    raidWatch.js            leitura do chat da live da raid
    raidState.js            raids em andamento (segura o $jogar)
    raidPending.js          raids pendentes
    twitchChat.js           cliente IRC da Twitch
```
