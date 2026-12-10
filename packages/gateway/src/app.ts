import { type Clock, Merger, type MergedTurn, type Rng, systemClock } from '@dsh-matrix/behavior';
import { buildInboundEnvelope, inboundSubject, type InboundEnvelope, type Publisher } from './bus.js';
import type { AgentSpec, GatewayConfig } from './config.js';
import { composeTurnText, parseMatrixAttachments } from './files.js';
import type { MatrixEvent } from './http.js';
import type { PlatformClient } from './platform.js';
import type { RoomDirectory, RoomFacts } from './room.js';
import { buildSessionKey, evaluateTrigger } from './trigger.js';
import { sessionMapKey, type Store } from './store.js';

/**
 * 入站编排：事务 → 触发判定 → 幂等 → 短窗合并 → 会话映射 → 总线。
 * 出站（C7 → DSL → 投递）在下一层接线，这里只负责把 turn 送进总线。
 *
 * 合并桶按 (orgId, senderId) 分（v3 契约），agent 维度单独记在 lastAgent 里；
 * 单 agent 部署下完全等价，多 agent 同人场景需要把 agent 编进 senderId。
 */
export interface GatewayAppDeps {
  readonly config: GatewayConfig;
  readonly store: Store;
  readonly publisher: Publisher;
  readonly platform: PlatformClient;
  /** 房间事实（私聊/成员）查询；触发判定不猜房间类型。 */
  readonly roomDirectory: RoomDirectory;
  readonly rng: Rng;
  readonly clock?: Clock;
  readonly log?: (msg: string, meta?: Record<string, unknown>) => void;
  readonly metrics?: { inc(name: string, labels?: Record<string, string>, delta?: number): void };
}

/** 线程/私聊里发这些词即视为取消当前 run。 */
const CANCEL_WORDS = new Set(['取消', '停止', '/cancel', '/stop', 'cancel', 'stop']);

export class GatewayApp {
  private readonly deps: GatewayAppDeps;
  private readonly clock: Clock;
  private readonly merger: Merger;
  private readonly lastAgent = new Map<string, string>();

  constructor(deps: GatewayAppDeps) {
    this.deps = deps;
    this.clock = deps.clock ?? systemClock();
    this.merger = new Merger({
      rng: deps.rng,
      clock: this.clock,
      shortWindow: deps.config.behavior.shortWindow,
      hardCap: deps.config.behavior.hardCap,
      maxPerBucket: deps.config.behavior.maxPerBucket,
      // 桶 id 里编了 roomId / threadRoot，这里据此区分 DM 与线程两种会话。
      resolveSessionKey: (orgId, bucketId) => {
        const threadRoot = bucketId.split('\u0000')[2] ?? '';
        return buildSessionKey(threadRoot ? 'thread' : 'dm', `${orgId}|${bucketId}`, 'all');
      },
      onFlush: (turn) => this.onTurn(turn),
    });
  }

  private agentForRoom(roomId: string): AgentSpec | undefined {
    const { agents } = this.deps.config;
    return agents.find((a) => a.rooms.length > 0 && a.rooms.includes(roomId)) ?? agents[0];
  }

  /**
   * 配置里显式列出的房间视为「智能体已在房」（配置即 ACL，AS 收得到事件就说明在房）；
   * 其余房间查 Synapse，查不到就按不在房处理。
   */
  private async roomFactsFor(roomId: string, agent: AgentSpec): Promise<RoomFacts> {
    if (agent.rooms.includes(roomId)) return { isDirect: false, agentJoined: true };
    const agentMxid = `@${agent.localpart}:${this.deps.config.matrix.serverName}`;
    return this.deps.roomDirectory.facts(roomId, agentMxid);
  }

  /** 审计失败只记日志，不能阻断主流程。 */
  private async audit(entry: Parameters<Store['writeAudit']>[0]): Promise<void> {
    try {
      await this.deps.store.writeAudit(entry);
    } catch (err) {
      this.deps.log?.('审计写入失败', { action: entry.action, error: (err as Error).message });
    }
  }

  async handleTransaction(_txnId: string, events: readonly MatrixEvent[]): Promise<void> {
    for (const event of events) {
      try {
        await this.handleEvent(event);
      } catch (err) {
        this.deps.log?.('事件处理失败', { eventId: event.event_id, error: (err as Error).message });
      }
    }
  }

  async handleEvent(event: MatrixEvent): Promise<void> {
    const fresh = await this.deps.store.markProcessed({
      eventId: event.event_id,
      roomId: event.room_id,
      senderMxid: event.sender,
    });
    if (!fresh) return;

    const agent = this.agentForRoom(event.room_id);
    if (!agent) return;

    // 撤回：把还没 flush 的消息从缓冲拿掉；已发出的不动（契约 §6）
    if (event.type === 'm.room.redaction') {
      await this.handleRecall(event, agent);
      return;
    }

    // 只对消息查房间事实：invite/join 阶段幽灵还没进房，查了只会 403 并把负缓存带进首条消息
    if (event.type !== 'm.room.message') {
      this.deps.log?.('未触发', { eventId: event.event_id, reason: 'not_message' });
      return;
    }

    const content = event.content ?? {};
    const relates = content['m.relates_to'];
    const threadRoot =
      relates && typeof relates === 'object' && typeof (relates as Record<string, unknown>)['event_id'] === 'string'
        ? String((relates as Record<string, unknown>)['event_id'])
        : '';

    const facts = await this.roomFactsFor(event.room_id, agent);
    const decision = evaluateTrigger({
      eventId: event.event_id,
      roomId: event.room_id,
      senderMxid: event.sender,
      type: event.type,
      content,
      // 私聊只认房间事实：成员恰好两人且含智能体。不能因为 rooms 为空就把群当 DM。
      isDirect: agent.trigger.includes('dm') && facts.isDirect,
      agentMxid: `@${agent.localpart}:${this.deps.config.matrix.serverName}`,
      agentLocalpart: agent.localpart,
      allowedRooms: agent.rooms,
      alreadyProcessed: false,
      isRoomMember: facts.agentJoined,
    });

    if (!decision.hit) {
      this.deps.log?.('未触发', { eventId: event.event_id, reason: decision.reason });
      return;
    }

    const body = typeof content['body'] === 'string' ? content['body'] : '';

    // 取消指令不参与合并：直接终止该会话当前 run
    if (CANCEL_WORDS.has(body.trim().toLowerCase())) {
      const session = await this.deps.store.getSession(sessionMapKey(agent.id, event.room_id, threadRoot, event.sender));
      if (session) {
        await this.deps.platform.deleteSession(session.sessionId, 'user-cancel');
        this.deps.log?.('用户取消', { sessionId: session.sessionId });
        await this.audit({
          traceId: event.event_id,
          matrixEvent: event.event_id,
          sessionId: session.sessionId,
          agentId: agent.id,
          roomId: event.room_id,
          senderMxid: event.sender,
          action: 'session.cancelled',
          detail: { word: body.trim() },
        });
      }
      return;
    }

    // 桶 id：发送者 + 房间 + 线程根，保证不同房间/线程互不串话
    const bucketId = `${event.sender}\u0000${event.room_id}\u0000${threadRoot}`;
    this.lastAgent.set(bucketId, agent.id);
    const attachments = parseMatrixAttachments(content);
    this.merger.push({
      orgId: this.deps.config.bus.orgId,
      senderId: bucketId,
      messageId: event.event_id,
      text: body,
      receivedAt: this.clock.now(),
      ...(attachments.length > 0 ? { attachments } : {}),
    });
  }

  /** 撤回事件：content.redacts 是被撤消息的 event_id。 */
  private async handleRecall(event: MatrixEvent, agent: AgentSpec): Promise<void> {
    const content = event.content ?? {};
    const redacts = content['redacts'];
    const target = typeof redacts === 'string' ? redacts : '';
    if (!target) {
      this.deps.log?.('撤回事件缺 redacts', { eventId: event.event_id });
      return;
    }
    const removed = this.merger.removeMessage(this.deps.config.bus.orgId, target);
    this.deps.log?.('消息撤回', { target, removed });
    await this.audit({
      traceId: event.event_id,
      matrixEvent: event.event_id,
      agentId: agent.id,
      roomId: event.room_id,
      senderMxid: event.sender,
      action: removed ? 'message.recalled' : 'message.recall_missed',
      detail: { redactedEventId: target },
    });
    if (removed) this.deps.metrics?.inc('gateway_messages_recalled_total');
  }

  private async onTurn(turn: MergedTurn): Promise<void> {
    const [senderMxid = turn.senderId, roomId = '', threadRoot = ''] = turn.senderId.split('\u0000');
    const agentId = this.lastAgent.get(turn.senderId) ?? this.deps.config.agents[0]?.id;
    if (!agentId) return;
    const agentLocalpart = this.deps.config.agents.find((a) => a.id === agentId)?.localpart;

    const mapKey = sessionMapKey(agentId, roomId, threadRoot, senderMxid);

    let sessionId = (await this.deps.store.getSession(mapKey))?.sessionId;
    if (!sessionId) {
      sessionId = turn.sessionKey;
      await this.deps.store.putSession({
        mapKey,
        sessionId,
        agentId,
        roomId,
        threadRoot,
        userId: senderMxid,
      });
    }

    const envelope: InboundEnvelope = buildInboundEnvelope({
      orgId: turn.orgId,
      eventId: turn.messageIds[0] ?? `evt-${this.clock.now()}`,
      traceId: turn.messageIds[0] ?? `trace-${this.clock.now()}`,
      sessionId,
      userId: senderMxid,
      agentId,
      ...(agentLocalpart ? { agentLocalpart } : {}),
      roomId,
      threadRoot,
      senderMxid,
      // 纯文件消息没有正文，给引擎一句纯事实的附件说明
      text: composeTurnText(turn.text, turn.attachments),
      occurredAt: this.clock.now(),
      ttlSeconds: this.deps.config.bus.inboundTtlSeconds,
      ...(turn.attachments.length > 0
        ? {
            attachments: turn.attachments.map((a) => ({
              mxc: a.uri,
              ...(a.name !== undefined ? { name: a.name } : {}),
              ...(a.sizeBytes !== undefined ? { size: a.sizeBytes } : {}),
              ...(a.mime !== undefined ? { mime: a.mime } : {}),
            })),
          }
        : {}),
    });

    await this.deps.publisher.publish(
      inboundSubject(this.deps.config.bus.eventPrefix, turn.orgId),
      new TextEncoder().encode(JSON.stringify(envelope)),
      { msgId: envelope.eventId, ttlSeconds: this.deps.config.bus.inboundTtlSeconds },
    );

    await this.audit({
      traceId: envelope.traceId,
      matrixEvent: envelope.eventId,
      sessionId,
      agentId,
      roomId,
      senderMxid,
      action: 'turn.published',
      detail: {
        textLength: envelope.text.length,
        messageCount: turn.messageIds.length,
        attachmentCount: turn.attachments.length,
      },
    });
    this.deps.metrics?.inc('gateway_turns_published_total');
  }

  /** 停机前把桶里剩的都冲出去。 */
  async close(): Promise<void> {
    await this.merger.flushAll();
    this.merger.dispose();
  }
}
