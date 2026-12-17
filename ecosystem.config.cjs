module.exports = {
  apps: [
    {
      name: 'stream-chat-bot',
      script: 'src/supervisor.js',
      cwd: __dirname,
      autorestart: true,
    },
  ],
};
