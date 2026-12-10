import React, { useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { Button, Input, InputNumber, Select, Tag, Table, Popconfirm, Tabs } from '@arco-design/web-react';
import '@arco-design/web-react/dist/css/arco.css';
import './style.css';

type Audit = {
  decision: string | null;
  source: string;
  reason: string;
  score: number;
  soft_score: number | null;
  feedback: boolean | null;
};
type View = {
  clients: {
    accounts: {
      agent: string;
      generation: string;
      status: string;
      last_sync: string | null;
      errors: number;
      gaps: number;
      pending: number;
      backlog: number;
    }[];
    rooms: {
      room: string;
      agent: string;
      status: string;
      inviter: string | null;
      version: number | null;
      members: number;
      actions: string[];
    }[];
  };
  room: string;
  agent: string;
  policy: { agents: string[]; quota: number; threshold: number; level: string; observing: boolean };
  stats: {
    suggestion: { threshold: number; falsePositive: number; falseNegative: number } | null;
    quota: number;
    used: string;
    mentions: string;
    signals: string;
    report: { total: number; falsePositive: number; falseNegative: number };
  };
  audit: Audit[];
  tasks: { id: string; status: string; updates: number; updated_at: string }[];
  overview: {
    alerts: string[];
    reviews: { id: string; attempts: number; stage: string }[];
    counts: Record<string, number>;
    files: { ref: string; status: string; expires_at: string }[];
    audit: { seq: number; kind: string; outcome: string; at: string }[];
  };
  digest: { kind: string; source: string; recorded_at: string }[];
};
function Dashboard() {
  const [token, setToken] = useState(''),
    [rooms, setRooms] = useState<string[]>([]),
    [view, setView] = useState<View>();
  const [error, setError] = useState(''),
    [busy, setBusy] = useState(false);
  const seq = useRef(0);
  async function api(path: string, method = 'GET', data?: unknown) {
    const res = await fetch('/admin/' + path, {
      headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
      method,
      ...(data ? { body: JSON.stringify(data) } : {}),
    });
    if (!res.ok) throw Error(res.status === 401 ? '管理令牌无效' : '请求失败，请检查房间权限或输入范围。');
    return res.json();
  }
  async function load(room?: string, agent?: string, write?: () => Promise<unknown>) {
    const version = ++seq.current;
    setError('');
    setBusy(true);
    try {
      if (write) await write();
      if (!room) {
        const list: string[] = await api('rooms');
        setRooms(list);
        room = list[0]!;
      }
      const route = 'rooms/' + encodeURIComponent(room);
      const q = '?room=' + encodeURIComponent(room);
      const policy = await api(route + '/config');
      const target = agent ?? policy.agents[0];
      const [stats, audit, digest, tasks, overview, clients] = await Promise.all([
        api('quota' + q),
        api('agents/' + encodeURIComponent(target) + '/decisions' + q),
        api(route + '/digest'),
        api('tasks' + q + '&agent=' + encodeURIComponent(target)),
        api('overview' + q),
        api('client-status'),
      ]);
      if (seq.current === version)
        setView({ room, agent: target, policy, stats, audit, digest, tasks, overview, clients });
    } catch (e) {
      if (seq.current === version) setError((e as Error).message);
    } finally {
      if (seq.current === version) setBusy(false);
    }
  }
  const v = view;
  const labels: Record<string, string> = {
    pending: '待确认',
    claimed: '已认领',
    running: '进行中',
    closed: '已关闭',
    cancelled: '已取消',
    withdrawn: '已撤回',
    expired: '已过期',
    registered: '已登记',
    verified: '已核对摘要',
  };
  function rate(row: Audit, expected: boolean) {
    if (v)
      void load(v.room, v.agent, () =>
        api('feedback?room=' + encodeURIComponent(v.room), 'POST', {
          agent: v.agent,
          source: String(row.source),
          expected,
        }),
      );
  }
  return (
    <main>
      <header>
        <strong>Room Sense</strong>
        <Tag color={v && !v.policy.observing ? 'orange' : 'arcoblue'}>
          {!v ? '未连接' : v.policy.observing ? '观察模式' : '业务执行模式'}
        </Tag>
        {v && (
          <Button
            onClick={() => {
              seq.current++;
              setView(undefined);
              setToken('');
              setBusy(false);
              setRooms([]);
            }}
          >
            退出
          </Button>
        )}
      </header>
      {error && <p role="alert">{error}</p>}
      {!v ? (
        <section className="login">
          <h1>房间管理</h1>
          <p>使用当前组织的管理令牌登录</p>
          <Input.Password
            value={token}
            onChange={setToken}
            placeholder="管理令牌"
            onPressEnter={() => load()}
          />
          <Button type="primary" loading={busy} onClick={() => load()}>
            进入看板
          </Button>
        </section>
      ) : (
        <>
          <nav>
            <Select aria-label="房间" value={v.room} options={rooms} onChange={(r) => load(r)} />
            <Select
              aria-label="智能体"
              value={v.agent}
              options={v.policy.agents}
              onChange={(a) => load(v.room, a)}
            />
            <Tag>{v.policy.level}</Tag>
            <Button loading={busy} onClick={() => load(v.room, v.agent)}>
              刷新
            </Button>
          </nav>
          <div className="metrics">
            {[
              ['评分记录', v.stats.signals],
              ['显式提及', v.stats.mentions],
              ['近一小时主动发言', v.stats.used + ' / ' + v.stats.quota],
              ['有效回评', v.stats.report.total],
            ].map(([k, n]) => (
              <section key={k}>
                {k}
                <b>{n}</b>
              </section>
            ))}
          </div>
          <Tabs defaultActiveTab="policy">
            <Tabs.TabPane title="参与策略与审计" key="policy">
              <section>
                <h2>参与策略</h2>
                <nav>
                  <Tag color={Number(v.overview.counts.paused) ? 'red' : 'blue'}>
                    {Number(v.overview.counts.paused) ? '已停发' : '未停发'}
                  </Tag>
                  今日用量 {v.overview.counts.daily_tokens}　每日预算
                  <InputNumber
                    min={0}
                    max={2147483647}
                    precision={0}
                    value={v.overview.counts.daily_limit}
                    onChange={(daily_limit) =>
                      setView({
                        ...v,
                        overview: { ...v.overview, counts: { ...v.overview.counts, daily_limit } },
                      })
                    }
                  />
                  单任务累计 token 上限
                  <InputNumber
                    min={1}
                    precision={0}
                    placeholder="未单独配置"
                    value={v.overview.counts.task_token_limit || undefined}
                    onChange={(task_token_limit) =>
                      setView({
                        ...v,
                        overview: { ...v.overview, counts: { ...v.overview.counts, task_token_limit } },
                      })
                    }
                  />
                  {[false, true].map((toggle) => (
                    <Button
                      key={String(toggle)}
                      loading={busy}
                      onClick={() =>
                        load(v.room, v.agent, () =>
                          api('control?room=' + encodeURIComponent(v.room), 'PUT', {
                            paused: toggle
                              ? !Number(v.overview.counts.paused)
                              : !!Number(v.overview.counts.paused),
                            daily_limit: v.overview.counts.daily_limit,
                            task_token_limit: v.overview.counts.task_token_limit || undefined,
                          }),
                        )
                      }
                    >
                      {toggle ? (Number(v.overview.counts.paused) ? '解除停发' : '立即停发') : '保存预算'}
                    </Button>
                  ))}
                </nav>
                {!!Number(v.overview.counts.budget_exhausted) && (
                  <p role="alert">今日预算已用尽，仅允许显式请求。</p>
                )}
                <nav>
                  主动阈值
                  <InputNumber
                    min={0}
                    max={1}
                    step={0.01}
                    value={v.policy.threshold}
                    onChange={(threshold) => setView({ ...v, policy: { ...v.policy, threshold } })}
                  />
                  每小时上限
                  <InputNumber
                    min={0}
                    max={100}
                    precision={0}
                    value={v.policy.quota}
                    onChange={(quota) => setView({ ...v, policy: { ...v.policy, quota } })}
                  />
                  <Button
                    type="primary"
                    loading={busy}
                    onClick={() =>
                      load(v.room, v.agent, () =>
                        api('rooms/' + encodeURIComponent(v.room) + '/config', 'PUT', {
                          threshold: v.policy.threshold,
                          quota: v.policy.quota,
                        }),
                      )
                    }
                  >
                    保存策略
                  </Button>
                </nav>
                <p>
                  已保存阈值下的旁听回评　误触发 {v.stats.report.falsePositive}　漏触发{' '}
                  {v.stats.report.falseNegative}　·　保存不改变运行模式
                  {v.stats.suggestion && (
                    <>
                      　·　回评建议阈值 {v.stats.suggestion.threshold}，预计误触发{' '}
                      {v.stats.suggestion.falsePositive}，漏触发 {v.stats.suggestion.falseNegative}
                    </>
                  )}
                </p>
              </section>
              <section>
                <h2>
                  评分审计　<small>最近 100 条</small>
                </h2>
                <Table
                  rowKey="source"
                  data={v.audit}
                  columns={[
                    { title: '来源序号', dataIndex: 'source' },
                    { title: '规则', dataIndex: 'reason' },
                    {
                      title: '消费结果',
                      dataIndex: 'decision',
                      render: (value: string | null) =>
                        value
                          ? ((
                              {
                                explicit: '显式提及',
                                candidate: '参与候选',
                                silent: '旁听',
                                expired: '已过期',
                                superseded: '已编辑',
                                withdrawn: '已撤回',
                              } as Record<string, string>
                            )[value] ?? '已跳过')
                          : '未记录',
                    },
                    { title: '规则分', dataIndex: 'score' },
                    { title: '软评分', dataIndex: 'soft_score', render: (x) => x ?? '—' },
                    {
                      title: '预期参与',
                      render: (_, r: Audit) => (
                        <>
                          {[true, false].map((x) => (
                            <Button
                              key={String(x)}
                              size="mini"
                              disabled={busy}
                              type={r.feedback === x ? 'primary' : 'secondary'}
                              onClick={() => rate(r, x)}
                            >
                              {x ? '应参与' : '应旁听'}
                            </Button>
                          ))}
                        </>
                      ),
                    },
                  ]}
                />
              </section>
            </Tabs.TabPane>
            <Tabs.TabPane title="任务进度" key="tasks">
              <section>
                <h2>任务进度 · {v.agent}</h2>
                <Table
                  rowKey="id"
                  data={v.tasks}
                  columns={[
                    {
                      title: '任务编号',
                      dataIndex: 'id',
                      render: (id: string) => <code title={id}>{id.slice(0, 12)}</code>,
                    },
                    {
                      title: '状态',
                      dataIndex: 'status',
                      render: (s: string) => <Tag>{labels[s] ?? s}</Tag>,
                    },
                    { title: '进度回执', dataIndex: 'updates' },
                    {
                      title: '最近更新',
                      dataIndex: 'updated_at',
                      render: (x: string) => new Date(x).toLocaleString(),
                    },
                    {
                      title: '操作',
                      render: (_, r: View['tasks'][number]) =>
                        ['pending', 'claimed', 'running'].includes(r.status) ? (
                          <Popconfirm
                            title="确认取消此任务？"
                            onOk={() =>
                              load(v.room, v.agent, () =>
                                api(
                                  'tasks/' +
                                    r.id +
                                    '/cancel?room=' +
                                    encodeURIComponent(v.room) +
                                    '&agent=' +
                                    encodeURIComponent(v.agent),
                                  'POST',
                                  { reason: 'operator_cancelled' },
                                ),
                              )
                            }
                          >
                            <Button disabled={busy} status="danger" size="small">
                              取消任务
                            </Button>
                          </Popconfirm>
                        ) : (
                          '—'
                        ),
                    },
                  ]}
                />
              </section>
            </Tabs.TabPane>
            <Tabs.TabPane title="议题与文件" key="files">
              <section>
                <h2>议题来源</h2>
                {v.digest.length
                  ? v.digest.map((d) => (
                      <p key={d.source}>
                        {d.kind === 'open' ? '未决' : '决定'}　#{d.source}　
                        {new Date(d.recorded_at).toLocaleString()}
                      </p>
                    ))
                  : '暂无有效议题'}
              </section>
              <section>
                <h2>附件登记</h2>
                <Table
                  rowKey="ref"
                  data={v.overview.files}
                  columns={[
                    { title: '附件编号', dataIndex: 'ref' },
                    { title: '状态', dataIndex: 'status', render: (s: string) => labels[s] ?? s },
                    {
                      title: '到期时间',
                      dataIndex: 'expires_at',
                      render: (x: string) => new Date(x).toLocaleString(),
                    },
                  ]}
                />
              </section>
            </Tabs.TabPane>
            <Tabs.TabPane title="令通账号与授权" key="clients">
              <section>
                <h3>设备同步</h3>
                <Table
                  rowKey="agent"
                  data={v.clients.accounts}
                  pagination={{ pageSize: 10 }}
                  columns={[
                    { title: '账号', dataIndex: 'agent' },
                    { title: '所有权代次', dataIndex: 'generation' },
                    { title: '状态', dataIndex: 'status' },
                    {
                      title: '最近同步',
                      dataIndex: 'last_sync',
                      render: (t: string | null) => (t ? new Date(t).toLocaleString() : '尚未同步'),
                    },
                    { title: '连续错误', dataIndex: 'errors' },
                    { title: '缺口', dataIndex: 'gaps' },
                    { title: '积压', dataIndex: 'backlog' },
                    { title: '待核账', dataIndex: 'pending' },
                  ]}
                />
              </section>
              <section>
                <h3>邀请与房间权限</h3>
                <p>显示最近 500 条房间记录。实际发送前还会校验实时成员、加密及暂停状态。</p>
                <Table
                  rowKey={(r) => JSON.stringify([r.room, r.agent])}
                  data={v.clients.rooms}
                  pagination={{ pageSize: 10 }}
                  columns={[
                    { title: '房间', dataIndex: 'room' },
                    { title: '账号', dataIndex: 'agent' },
                    { title: '邀请人', dataIndex: 'inviter' },
                    { title: '状态或冻结原因', dataIndex: 'status' },
                    { title: '审批版本', dataIndex: 'version' },
                    { title: '批准人数', dataIndex: 'members' },
                    {
                      title: '配置动作',
                      dataIndex: 'actions',
                      render: (a: string[]) => a.join('、') || '未开放',
                    },
                  ]}
                />
              </section>
            </Tabs.TabPane>
            <Tabs.TabPane title="运行监控" key="ops">
              <div className="metrics">
                {Object.entries({
                  backlog: '待投递',
                  dead: '死信',
                  review: '待核账',
                  blocked: '已拦截',
                  sent: '已送达',
                  pending_stops: '远端停止待确认',
                  unresolved: '执行状态未知',
                  awaiting_decryption: '待解密',
                  proactive_runs: '主动执行',
                  explicit_runs: '显式请求执行',
                }).map(([k, t]) => (
                  <section key={k}>
                    {t}
                    <b>{v.overview.counts[k]}</b>
                  </section>
                ))}
              </div>
              {Number(v.overview.counts.dead) + Number(v.overview.counts.review) > 0 && (
                <p role="alert">发现死信或待核账请求。请核对消费记录后再恢复。</p>
              )}
              <section>
                {v.overview.reviews.map((row) => (
                  <p key={row.id}>
                    {row.id.slice(0, 12)}　
                    {
                      (
                        {
                          preparing: '提交前准备',
                          reading: '读取结果',
                          sending: '投递',
                          reconciling: '核对平台收据',
                        } as Record<string, string>
                      )[row.stage]
                    }
                    　失败 {row.attempts} 次　
                    <Popconfirm
                      title={
                        row.stage === 'preparing'
                          ? '材料已修复，在原时限内重新准备并提交？'
                          : '已核对请求归属，继续读取或投递？'
                      }
                      onOk={() =>
                        load(v.room, v.agent, () =>
                          api('resume?room=' + encodeURIComponent(v.room), 'POST', { id: row.id }),
                        )
                      }
                    >
                      <Button disabled={busy}>继续处理</Button>
                    </Popconfirm>
                  </p>
                ))}
                <h2>操作记录</h2>
                <Table
                  rowKey="seq"
                  data={v.overview.audit}
                  columns={[
                    { title: '类型', dataIndex: 'kind' },
                    { title: '结果', dataIndex: 'outcome' },
                    { title: '时间', dataIndex: 'at', render: (x: string) => new Date(x).toLocaleString() },
                  ]}
                />
              </section>
            </Tabs.TabPane>
          </Tabs>
        </>
      )}
    </main>
  );
}
createRoot(document.getElementById('root')!).render(<Dashboard />);
