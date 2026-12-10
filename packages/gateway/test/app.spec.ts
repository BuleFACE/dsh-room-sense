import { createFakeClock, createSeededRng } from '@dsh-matrix/behavior';
import { describe, expect, it } from 'vitest';
import { GatewayApp } from '../src/app.js';
import type { InboundEnvelope, Publisher } from '../src/bus.js';
import { loadConfig } from '../src/config.js';
import type { MatrixEvent } from '../src/http.js';
import type { PlatformClient } from '../src/platform.js';
import type { RoomDirectory, RoomFacts } from '../src/room.js';
import { createMemoryStore, sessionMapKey } from '../src/store.js';

const env = {
  MATRIX_SERVER_NAME: '192.168.66.10',
  MATRIX_AS_TOKEN: 'as',
  MATRIX_HS_TOKEN: 'hs',
  PLATFORM_INTERNAL_TOKEN: 'p',
  C7_INTERNAL_TOKEN: 'c',
  GW_PG_URL: 'postgres://x',
  DSH_ORG_ID: 'corp',
};

function evt(id: string, body: string, overrides: Partial<MatrixEvent> = {}): MatrixEvent {
  return {
    event_id: id,
    room_id: '!dm-dsh-pilot:192.168.66.10',
    sender: '@alice:192.168.66.10',
    type: 'm.room.message',
    content: { msgtype: 'm.text', body },
    ...overrides,
  };
}

const DM: RoomFacts = { isDirect: true, agentJoined: true };

function directoryOf(facts: RoomFacts = DM): RoomDirectory {
  return { async facts() { return facts; } };
}

async function setup(facts: RoomFacts = DM) {
  const clock = createFakeClock(0);
  const published: Array<{ subject: string; envelope: InboundEnvelope; msgId: string }> = [];
  const publisher: Publisher = {
    async publish(subject, data, options) {
      published.push({
        subject,
        envelope: JSON.parse(new TextDecoder().decode(data)) as InboundEnvelope,
        msgId: options.msgId,
      });
    },
    async close() {},
  };
  const app = new GatewayApp({
    config: loadConfig(env),
    store: createMemoryStore(),
    publisher,
    platform: {} as PlatformClient,
    roomDirectory: directoryOf(facts),
    rng: createSeededRng(7),
    clock,
  });
  return { app, clock, published };
}

const tick = () => new Promise<void>((r) => setImmediate(r));

describe('入站编排', () => {
  it('三条消息合成一个信封，subject 与 subjectRef 正确', async () => {
    const { app, clock, published } = await setup();
    await app.handleEvent(evt('$1', '那个报告我看了'));
    clock.advance(500);
    await app.handleEvent(evt('$2', '数据好像不对'));
    clock.advance(500);
    await app.handleEvent(evt('$3', '你看下第三页'));
    clock.advance(1300);
    await tick();

    expect(published).toHaveLength(1);
    expect(published[0]?.subject).toBe('dsh.org.corp.business.im-inbound');
    expect(published[0]?.msgId).toBe('$1');
    expect(published[0]?.envelope.subjectRef).toBe('agent:dsh-pilot');
    expect(published[0]?.envelope.text).toBe('那个报告我看了\n数据好像不对\n你看下第三页');
  });

  it('重复 event_id 只处理一次', async () => {
    const { app, clock, published } = await setup();
    await app.handleEvent(evt('$dup', '在吗'));
    await app.handleEvent(evt('$dup', '在吗'));
    clock.advance(1300);
    await tick();
    expect(published).toHaveLength(1);
    expect(published[0]?.envelope.text).toBe('在吗');
  });

  it('非消息事件不触发', async () => {
    const { app, clock, published } = await setup();
    await app.handleEvent(evt('$r', '', { type: 'm.room.member' }));
    clock.advance(5000);
    await tick();
    expect(published).toHaveLength(0);
  });

  it('@dsh-* 自己的消息不触发', async () => {
    const { app, clock, published } = await setup();
    await app.handleEvent(evt('$self', '我是机器人', { sender: '@dsh-pilot:192.168.66.10' }));
    clock.advance(5000);
    await tick();
    expect(published).toHaveLength(0);
  });

  it('会话键确定且可复用', async () => {
    const { app, clock, published } = await setup();
    await app.handleEvent(evt('$a', '第一次'));
    clock.advance(1300);
    await tick();
    await app.handleEvent(evt('$b', '第二次'));
    clock.advance(1300);
    await tick();

    expect(published).toHaveLength(2);
    expect(published[0]?.envelope.sessionId).toBe(published[1]?.envelope.sessionId);
    expect(published[0]?.envelope.sessionId).toMatch(/^im-dm-[0-9a-f]{32}$/);
  });

  it('"取消"直接终止会话，不进合并', async () => {
    const clock = createFakeClock(0);
    const store = createMemoryStore();
    await store.putSession({
      mapKey: sessionMapKey('dsh-pilot', '!dm-dsh-pilot:192.168.66.10', '', '@alice:192.168.66.10'),
      sessionId: 'im-dm-live',
      agentId: 'dsh-pilot',
      roomId: '!dm-dsh-pilot:192.168.66.10',
      threadRoot: '',
      userId: '@alice:192.168.66.10',
    });
    const deleted: string[] = [];
    const published: unknown[] = [];
    const app = new GatewayApp({
      config: loadConfig(env),
      store,
      publisher: {
        async publish(subject, data) {
          published.push({ subject, data });
        },
        async close() {},
      },
      platform: {
        async deleteSession(sessionId: string) {
          deleted.push(sessionId);
        },
      } as unknown as PlatformClient,
      roomDirectory: directoryOf(),
      rng: createSeededRng(3),
      clock,
    });

    await app.handleEvent(evt('$cancel', '取消'));
    clock.advance(5000);
    await tick();

    expect(deleted).toEqual(['im-dm-live']);
    expect(published).toHaveLength(0);
  });

  it('合并投递后写一条审计', async () => {
    const clock = createFakeClock(0);
    const store = createMemoryStore();
    const app = new GatewayApp({
      config: loadConfig(env),
      store,
      publisher: { async publish() {}, async close() {} },
      platform: {} as PlatformClient,
      roomDirectory: directoryOf(),
      rng: createSeededRng(17),
      clock,
    });

    await app.handleEvent(evt('$audit', '记一下'));
    clock.advance(1300);
    await tick();

    const audit = await store.listAudit?.();
    expect(audit?.map((a) => a.action)).toContain('turn.published');
    const entry = audit?.find((a) => a.action === 'turn.published');
    expect(entry?.senderMxid).toBe('@alice:192.168.66.10');
    expect(entry?.agentId).toBe('dsh-pilot');
  });

  it('信封 deadline 等于 TTL 之后', async () => {
    const { app, clock, published } = await setup();
    await app.handleEvent(evt('$d', 'x'));
    clock.advance(1300);
    await tick();
    const env0 = published[0]?.envelope;
    expect(env0).toBeDefined();
    if (!env0) return;
    const delta = Date.parse(env0.deadline) - Date.parse(env0.occurredAt);
    expect(delta).toBe(300_000);
  });

  it('文件消息：信封带 mxc 附件，正文补附件说明', async () => {
    const { app, clock, published } = await setup();
    await app.handleEvent({
      event_id: '$file-1',
      room_id: '!dm-dsh-pilot:192.168.66.10',
      sender: '@alice:192.168.66.10',
      type: 'm.room.message',
      content: {
        msgtype: 'm.file',
        body: '报告.pdf',
        url: 'mxc://hs/m1',
        info: { size: 2048, mimetype: 'application/pdf' },
      },
    });
    clock.advance(1300);
    await tick();

    expect(published).toHaveLength(1);
    expect(published[0]?.envelope.attachments).toEqual([
      { mxc: 'mxc://hs/m1', name: '报告.pdf', size: 2048, mime: 'application/pdf' },
    ]);
    expect(published[0]?.envelope.text).toBe('[附件] 报告.pdf（application/pdf，2.0KB）');
  });

  it('群房间（三人）没 @ 智能体：不触发', async () => {
    const { app, clock, published } = await setup({ isDirect: false, agentJoined: true });
    await app.handleEvent(evt('$g1', '大家好，今天讨论一下'));
    clock.advance(5000);
    await tick();
    expect(published).toHaveLength(0);
  });

  it('群房间里 @ 到智能体：触发', async () => {
    const { app, clock, published } = await setup({ isDirect: false, agentJoined: true });
    await app.handleEvent(evt('$g2', '@dsh-pilot 帮忙看下'));
    clock.advance(1300);
    await tick();
    expect(published).toHaveLength(1);
  });

  it('智能体不在房里：不触发（AS 在房不等于智能体在房）', async () => {
    const { app, clock, published } = await setup({ isDirect: false, agentJoined: false });
    await app.handleEvent(evt('$g3', '@dsh-pilot 帮忙看下'));
    clock.advance(5000);
    await tick();
    expect(published).toHaveLength(0);
  });
});

