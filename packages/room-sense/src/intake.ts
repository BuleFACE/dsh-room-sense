import { createAppServiceServer } from '../../gateway/src/http.js';

export function intakeServer(
  port: number,
  hsToken: string,
  onTransaction: Parameters<typeof createAppServiceServer>[0]['onTransaction'],
  checkDatabase: () => Promise<unknown>,
) {
  return createAppServiceServer({
    host: '127.0.0.1',
    port,
    hsToken,
    onTransaction,
    // JetStream disruption must not stop durable intake into PG.
    ready: async () => {
      await checkDatabase();
      return true;
    },
  });
}
