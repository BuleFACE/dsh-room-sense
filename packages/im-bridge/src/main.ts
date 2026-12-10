import { startBridge } from './app.js';

const handle = await startBridge();

const shutdown = async (signal: string): Promise<void> => {
  console.log(`[im-bridge] 收到 ${signal}，开始收尾`);
  try {
    await handle.stop();
  } finally {
    process.exit(0);
  }
};

process.on('SIGINT', () => void shutdown('SIGINT'));
process.on('SIGTERM', () => void shutdown('SIGTERM'));
