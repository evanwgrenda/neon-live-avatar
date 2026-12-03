import { createAvatarServer } from './app.js';

async function main(): Promise<void> {
  const server = createAvatarServer();
  const { port, host } = await server.start();
  const persona = server.knowledgeStore.get();

  console.log(`[neon-live-avatar] API & WebSocket server listening on http://${host}:${port}`);
  console.log(`[neon-live-avatar] WebSocket Live endpoint: ws://${host}:${port}/ws/live`);
  console.log(
    `[neon-live-avatar] Persona loaded: ${persona.name} (${persona.factCount} facts from ${persona.knowledgeSource})`
  );
  console.log(
    `[neon-live-avatar] Gemini 4 Live model: ${server.config.geminiLiveModel} | engine=${server.config.defaultAvatarEngine} | visitorMode=${server.config.publicVisitorMode} | thinkingLevel=${server.config.thinkingLevel} | keyConfigured=${Boolean(server.config.geminiApiKey)} (source=${server.getApiKeySource()})`
  );

  const shutdown = async (signal: string): Promise<void> => {
    console.log(`\n[neon-live-avatar] Received ${signal}, shutting down cleanly...`);
    await server.close();
    process.exit(0);
  };

  process.once('SIGINT', () => void shutdown('SIGINT'));
  process.once('SIGTERM', () => void shutdown('SIGTERM'));
}

main().catch((err) => {
  console.error('[neon-live-avatar] Fatal startup error:', err);
  process.exit(1);
});
