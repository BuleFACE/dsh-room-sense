import { bootstrap } from './index.js';

const booted = await bootstrap();

const shutdown = async (signal: string): Promise<void> => {
  console.log(`[gateway] 收到 ${signal}，开始收尾`);
  try {
    await booted.close();
  } finally {
    process.exit(0);
  }
};

process.on('SIGINT', () => void shutdown('SIGINT'));
process.on('SIGTERM', () => void shutdown('SIGTERM'));
