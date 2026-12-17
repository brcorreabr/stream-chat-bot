# Stream Chat Bot

Bot de chat da Twitch.

O chat de destino (`TWITCH_CANAL`) e todas as outras opções são editáveis no admin.

## Requisitos

- Node.js 26.15.0 (`.nvmrc`)
- Windows, para a leitura do Discord (o app do Discord aberto e com notificações ligadas)
- Tokens da Twitch com escopo `chat:edit` (https://twitchtokengenerator.com)

## Instalação

```bash
npm install
cp .env.example .env   # e preencha TWITCH_CANAL e TWITCH_AUTO_TOKENS
```

## Execução

```bash
npm start              # supervisor + admin + bot
```

ou com pm2:

```bash
pm2 start ecosystem.config.cjs
pm2 save
```

`npm run bot` roda só o bot, sem o admin.

## Admin

http://127.0.0.1:8792 — edita o `.env` (salvar reinicia o bot), mostra os logs, as raids pendentes e as
raids de outros canais. Para abrir na rede local, use `ADMIN_REDE=on` com `ADMIN_SENHA` de 8+ caracteres.

## Atenção

**Não rode este bot junto com o `obs-json-bridge` / `obs-offstream`** com as mesmas contas: os dois
mandariam `$jogar`, avisos de casulo e `$raid` em dobro. Use um ou outro, ou desligue no bridge
(`TWITCH_AUTO_TOKENS` vazio / `DISCORD_NOTIF_CANAIS=off`) o que este bot já faz.

## Arquivos gerados

- `data/auto-chat.json` — tokens renovados
- `data/raids-pendentes.json`, `data/raids-historico.json` — estado das raids
- `logs/discord-notificacoes.log` — notificações lidas do Discord
