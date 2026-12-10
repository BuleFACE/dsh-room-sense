export function verify(path: string): Promise<{ image: string; platform: string }>;
export function record(
  scope: string,
  build: string,
): { scope: string; checks: { id: string; status: string; receiptSha256: string | null }[] };
export function checkEvidence(path: string): Promise<string>;
