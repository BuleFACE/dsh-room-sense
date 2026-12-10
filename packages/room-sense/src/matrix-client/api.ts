import { readFile } from 'node:fs/promises';
import { matrixOrigin } from '../device.js';
import type { Config } from '../config.js';
export type Account = {
  agent: string;
  device: string;
  firstBind?: boolean;
  previousDevice?: string;
  passwordFile?: string;
  tokenFile?: string;
};
export function accounts(raw: string, config: Config): Account[] {
  const list: Account[] = JSON.parse(raw);
  const required = new Set(Object.values(config.rooms).flatMap((r) => r.agents));
  if (!Array.isArray(list) || !list.length) throw Error('missing accounts');
  for (const a of list) {
    if (
      !a ||
      !required.delete(a.agent) ||
      (a.firstBind === true
        ? a.device !== undefined || !a.passwordFile || a.previousDevice !== undefined
        : a.firstBind !== undefined ||
          typeof a.device !== 'string' ||
          !/^[A-Za-z0-9_.-]{1,128}$/.test(a.device)) ||
      (a.previousDevice !== undefined &&
        (typeof a.previousDevice !== 'string' ||
          !/^[A-Za-z0-9_.-]{1,128}$/.test(a.previousDevice) ||
          a.device === a.previousDevice)) ||
      Object.keys(a).some(
        (k) => !['agent', 'device', 'firstBind', 'previousDevice', 'passwordFile', 'tokenFile'].includes(k),
      ) ||
      !!a.passwordFile === !!a.tokenFile ||
      typeof (a.tokenFile ?? a.passwordFile) !== 'string' ||
      !(a.tokenFile ?? a.passwordFile)?.trim()
    )
      throw Error('invalid account binding');
  }
  if (required.size) throw Error('missing agent');
  return list.map((a) => (a.firstBind ? { ...a, device: '' } : a));
}
export class MatrixFailure extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    readonly wait = 0,
  ) {
    super('Matrix request rejected');
  }
}
export class AuthenticationRequired extends Error {}
export type Json = Record<string, unknown>;
export function object(x: unknown): Json {
  if (!x || typeof x !== 'object' || Array.isArray(x)) throw Error('invalid Matrix object');
  return x as Json;
}
export function nonempty(x: unknown): x is string {
  return typeof x === 'string' && !!x.trim() && !x.includes('\0');
}
export class MatrixApi {
  readonly origin: string;
  private token = '';
  private refreshToken = '';
  private refreshing: Promise<void> | undefined;
  private persist: ((snapshot: string) => Promise<void>) | undefined;
  private snapshot() {
    return this.refreshToken ? 'rs13:' + JSON.stringify([this.token, this.refreshToken]) : this.token;
  }
  private async renew(previous: string) {
    if (this.refreshing) return this.refreshing;
    if (!this.token || !this.refreshToken) throw new AuthenticationRequired();
    if (previous !== this.token) return;
    this.refreshing = this.rotate().finally(() => {
      this.refreshing = undefined;
    });
    return this.refreshing;
  }
  private async rotate() {
    try {
      const result = await this.raw('v3/refresh', 'POST', { refresh_token: this.refreshToken }, false);
      if (
        !nonempty(result.access_token) ||
        (result.refresh_token !== undefined && !nonempty(result.refresh_token))
      )
        throw new AuthenticationRequired();
      this.token = result.access_token;
      if (nonempty(result.refresh_token)) this.refreshToken = result.refresh_token;
      await this.verify();
      await this.persist?.(this.snapshot());
    } catch {
      this.token = this.refreshToken = '';
      throw new AuthenticationRequired();
    }
  }
  private async verify() {
    const who = await this.raw('v3/account/whoami');
    if (
      who.user_id !== this.account.agent ||
      who.device_id !== this.account.device ||
      who.is_guest === true
    ) {
      this.token = this.refreshToken = '';
      throw new AuthenticationRequired();
    }
  }
  constructor(
    origin: string,
    readonly account: Account,
    readonly signal: AbortSignal,
    private request = fetch,
  ) {
    this.origin = matrixOrigin(origin);
  }
  async download(path: string) {
    if (
      !this.token ||
      !/^[a-z0-9.-]+(?:%3A\d+)?\/[\w-]+$/i.test(path) ||
      ['.', '..'].includes(path.split('/')[0]!)
    )
      throw Error('bad media path');
    await this.refreshing;
    if (!this.token) throw new AuthenticationRequired();
    const previous = this.token;
    const get = () =>
      this.request(this.origin + '/_matrix/client/v1/media/download/' + path, {
        headers: { Authorization: 'Bearer ' + this.token },
        redirect: 'error',
        signal: AbortSignal.any([this.signal, AbortSignal.timeout(15000)]),
      });
    const response = await get();
    if (response.status !== 401 || !this.refreshToken) return response;
    await response.body?.cancel();
    await this.renew(previous);
    return get();
  }
  async call(path: string, method = 'GET', body?: unknown, auth = true, mime?: string): Promise<Json> {
    if (auth) await this.refreshing;
    const previous = this.token;
    try {
      return await this.raw(path, method, body, auth, mime);
    } catch (e) {
      if (!auth || !(e instanceof AuthenticationRequired) || !this.refreshToken) throw e;
      await this.renew(previous);
      return this.raw(path, method, body, auth, mime);
    }
  }
  private async raw(path: string, method = 'GET', body?: unknown, auth = true, mime?: string): Promise<Json> {
    this.signal.throwIfAborted();
    if (auth && !this.token) throw new AuthenticationRequired();
    const headers: Record<string, string> = { 'Content-Type': mime ?? 'application/json' };
    if (auth) headers.Authorization = 'Bearer ' + this.token;
    const resp = await this.request(
      this.origin + (path === 'media/v3/upload' ? '/_matrix/' : '/_matrix/client/') + path,
      {
        method,
        headers,
        redirect: 'error',
        signal: AbortSignal.any([
          this.signal,
          AbortSignal.timeout(path.startsWith('v3/sync?') ? 45000 : 15000),
        ]),
        ...(body === undefined
          ? {}
          : { body: Buffer.isBuffer(body) ? new Uint8Array(body) : JSON.stringify(body) }),
      },
    );
    const reader = resp.body?.getReader();
    const data: Uint8Array[] = [];
    let length = 0;
    if (reader)
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if ((length += value.length) > 16 * 1024 * 1024) {
          await reader.cancel();
          throw Error('oversized Matrix response');
        }
        data.push(value);
      }
    let json: Json = {};
    try {
      const decoded = JSON.parse(Buffer.concat(data).toString('utf8'));
      json = path.endsWith('/state') && Array.isArray(decoded) ? { state: decoded } : object(decoded);
    } catch {
      if (resp.ok) throw Error('invalid response');
    }
    if (!resp.ok) {
      if (resp.status === 401 || json.errcode === 'M_UNKNOWN_TOKEN' || json.errcode === 'M_MISSING_TOKEN')
        throw new AuthenticationRequired();
      const delay = Math.max(
        Number(resp.headers.get('retry-after')) * 1000 || 0,
        Number(json.retry_after_ms) || 0,
      );
      throw new MatrixFailure(
        resp.status,
        String(json.errcode ?? ''),
        Math.min(2147483647, Math.max(0, delay)),
      );
    }
    return json;
  }
  async authenticate(saved?: string, persist?: (snapshot: string) => Promise<void>) {
    this.persist = persist;
    this.token = this.refreshToken = '';
    if (!this.account.device) throw new AuthenticationRequired();
    const { agent, device, passwordFile, tokenFile } = this.account;
    const versions = await this.call('versions', 'GET', undefined, false);
    if (
      !Array.isArray(versions.versions) ||
      !versions.versions.some((v) => typeof v === 'string' && /^v1\.\d+$/.test(v))
    )
      throw new AuthenticationRequired();
    if (tokenFile) this.token = (await readFile(tokenFile, 'utf8')).trim();
    else if (saved?.startsWith('rs13:')) {
      const [access, refresh] = JSON.parse(saved.slice(5));
      if (!nonempty(access) || !nonempty(refresh)) throw new AuthenticationRequired();
      this.token = access;
      this.refreshToken = refresh;
    } else if (saved) this.token = saved;
    else {
      const login = await this.call('v3/login', 'GET', undefined, false);
      if (
        !passwordFile ||
        !Array.isArray(login.flows) ||
        !login.flows.some((x) => x?.type === 'm.login.password')
      )
        throw new AuthenticationRequired();
      const password = (await readFile(passwordFile, 'utf8')).replace(/\r?\n$/, '');
      if (!password) throw new AuthenticationRequired();
      const r = await this.call(
        'v3/login',
        'POST',
        {
          type: 'm.login.password',
          identifier: { type: 'm.id.user', user: agent },
          password,
          device_id: device,
          refresh_token: true,
          initial_device_display_name: 'RoomSense',
        },
        false,
      );
      if (r.user_id !== agent || r.device_id !== device || !nonempty(r.access_token))
        throw new AuthenticationRequired();
      this.token = r.access_token;
      if (nonempty(r.refresh_token)) this.refreshToken = r.refresh_token;
    }
    if (!nonempty(this.token)) throw new AuthenticationRequired();
    try {
      await this.verify();
    } catch (e) {
      if (!(e instanceof AuthenticationRequired) || !this.refreshToken) throw e;
      await this.renew(this.token);
      return this.token;
    }
    if (this.snapshot() !== saved) await persist?.(this.snapshot());
    return this.token;
  }
  sync(since?: string) {
    const q = new URLSearchParams({ timeout: since ? '30000' : '0' });
    if (since) q.set('since', since);
    return this.call('v3/sync?' + q);
  }
}
