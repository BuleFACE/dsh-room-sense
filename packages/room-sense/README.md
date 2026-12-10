# Room Sense V1.5 开发入口

默认以观察模式启动。设计依据为 [V1.5 文档目录](../../docs/RoomSense-V1.5/)。Node.js 24，命令在仓库根目录运行。

> **令通接入状态**　普通账号支持观察、单房试点和逐房批准的生产入口。第十三阶段已在本地验证，真实令通与模型平台待联试。下文涉及 AS 注册、HS Token 和代理发送的步骤仅适用于 AS 部署，不应在令通执行。详见[独立客户端适配方案](../../docs/RoomSense-V1.5/05-令通独立客户端适配方案.md)。

## 第十阶段普通账号观察

仓库根目录执行 `npm run verify:stage10`，使用 PGlite、模拟 Matrix 与本机探针，不需要真实账号。服务默认保留 `as`，令通须显式配置 `RS_MATRIX_MODE=client` 和 `RS_MODE=observe`。正式运行的逐房审批和开关见第十三阶段。`npm start -- simulate` 仍使用本地模拟。

仅在已获授权的明文测试房间配置专用账号，事先通过令通正常入室。准备独立 PostgreSQL、NATS JetStream 和可信 HTTPS 入口。以下为文件内容示例，路径按运行节点调整。

| 设置 | 内容 |
|---|---|
| `RS_MATRIX_ORIGIN` | `https://matrix.example.org`，内网 CA 必须受运行节点信任 |
| `RS_CONFIG_FILE` | `{"org":"demo","rooms":{"!test:example.org":{"level":"c1","encrypted":false,"agents":["@rs_ops:example.org"]}}}` |
| `RS_ACCOUNTS_FILE` | `[{"agent":"@rs_ops:example.org","device":"ROOMSENSE_OPS_01","passwordFile":"/run/secrets/ops-password"}]`，每个 MXID 恰好一项，也可将 `passwordFile` 换成该设备的 `tokenFile` |
| `RS_KEYRING_FILE` | `{"active":"k1","keys":{"k1":"<替换为随机生成的64位十六进制密钥>"}}` |
| `RS_VAULT_DIR` | 专用持久化目录，仅服务账号可读写，和数据库一起备份 |
| `RS_DATABASE_URL_FILE`、`RS_NATS_URL_FILE` | 各保存对应连接串。需要消费回放时再配置预建的 `RS_CONSUMER` |

凭据文件仅对服务账号开放。执行 `npm start` 后检查本机 `/healthz` 和 `/readyz`。后者检查数据库和各账号同步进度，不能证明总线正常或已获业务授权。核对 `sense.client_session` 的 `status`、`last_sync` 及发件箱积压。首次同步不存历史正文，观察期获准增量可入库，不触发模型、下载或回复。

密码登录成功后重启复用加密令牌。出现 `auth_required` 时确认原设备仍有效，更新同设备 `tokenFile` 后重启。换设备、换服务地址须先人工核账。遇到退群、转密、无法补齐的缺口或无效游标，服务保持未就绪，须人工核查，不自动解冻或补发。禁止通过清空数据库或密钥库恢复。

## 第十一阶段房间授权与受控回复

执行 `npm run verify:stage11` 可离线验证 MC-13 至 MC-22。批准范围由运维管理的 `RS_CONFIG_FILE` 定义，修改后重启生效。未列出的房间只记录房间 ID、设备所属账号、邀请人、状态和更新时间。启用本地管理端口时，凭管理令牌访问 `GET /admin/client-rooms` 查看最近 500 条记录。

```json
{
  "org": "demo",
  "rooms": {
    "!test:example.org": {
      "level": "c1",
      "encrypted": false,
      "agents": ["@rs_ops:example.org"],
      "client": {
        "version": 1,
        "members": ["@owner:example.org"],
        "interactions": []
      }
    }
  }
}
```

- `members` 为全部获准真人的完整 MXID。房间实际加入成员必须恰好等于该列表与 `agents` 的并集。私聊另在房间下配置 `directMember`，须与唯一真人一致。要求房间已有 `m.room.power_levels` 且 `m.room.history_visibility` 为 `joined`。缺少证据时不放行。
- 默认不自动入室。向 `client` 增加 `"inviter":"@owner:example.org"` 即明确批准该真人邀请指定账号进入该房间，**观察模式下也会接受匹配邀请**。不需要自动入室时省略此项。
- 签收数据流向、模型和 C7 契约后，单账号试点使用 `RS_MODE=pilot`、`RS_ACTIVE_ROOMS=["!test:example.org"]`、预建的 `RS_CONSUMER`、`RS_PLATFORM_ORIGIN`、`RS_PLATFORM_TOKEN_FILE`、`RS_C7_ORIGIN` 和 `RS_C7_TOKEN_FILE`。仅 C1 明文房的明确提及可触发回复。媒体默认关闭，主动认领和加密业务发送保持关闭。
- `interactions` 默认关闭。按需分别加入 `read`、`typing`、`reaction`，依次允许对触发消息标记已读、短时显示输入状态、回复成功后表态 ✅。每次操作复验身份与房间状态。
- 成员、权限、历史范围发生变化或出现断档时冻结。查验 `sense.client_room` 和 `sense.client_freeze`，核实真实成员和权限后更新名单、递增 `client.version` 并重启，重新建立静默基线。升版不能解除加密冻结。撤销试点时停服务并切回 `observe`，撤销采集许可时移除对应房间及不再使用的账号。

## 第十二阶段扩展与交付

执行 `npm run verify:stage12` 跑专项测试，`npm run verify:protocol` 合并第十至十三阶段回归。安装依赖时官方 Rust SDK 会按当前架构下载原生库。离线节点使用预先构建且验过架构的镜像。部署、回退及验收记录见[独立交付手册](../../deploy/client.md)。

1. 单房试点的 `client.media` 可分别授权 `analyze` 和 `file`，例如 `"media":["analyze","file"]`。修改配置时递增 `client.version` 并重启。仅允许本账号看到且由请求人发送的同线程文件。每次最多 3 份，单份上限 32 MiB，合计 48 MiB。回传仅支持明确要求的 md、txt、py 文件且小于 10 MiB。回传重试复用已确认的 MXC 和事务号。授权或加密状态变化会阻断后续动作。
2. 管理后台增加“令通账号与授权”页签。`GET /admin/client-status` 需要管理令牌，显示最近同步、所有权代次、连续错误、缺口、积压、待确认投递、审批版本、邀请及冻结原因。管理端只绑定回环地址。
3. 加密观察使用独立的新设备和单个已批准的 C2/C3 加密房间，要求 `encrypted=true`、`client.members` 和 `joined` 历史可见性。设置 `RS_MODE=observe`、`RS_MATRIX_MODE=client` 和 `RS_CRYPTO_FILE`。文件包含 `room`、`store`、`passphraseFile`、`pins`。`store` 指向专用持久化目录，口令文件内容至少 32 个随机字符。仅首次建新设备可执行 `npm run client:enroll -- create`。该命令只在本地生成密钥并输出公开指纹，已存在目录拒绝覆盖。
4. 通过可信渠道独立核对设备，把本机及每个获准成员设备的 `agent`、`device`、`ed25519`、`curve25519` 公钥指纹记录在 `pins` 数组。不得复用其他客户端的设备 ID。复原时必须有原加密 SQLite 目录及口令。启动后原有 `/sync` 循环驱动 SDK，可能发布设备公钥与一次性公钥。仅验证新消息解密，正文不进模型、不入业务库。`crypto_baseline` 表示已建立基线，`crypto_verified` 表示已验证增量，`decryption_failed` 需人工核查缺钥或信任异常。独立 SDK 演练已覆盖加密文本、附件和表态，观察模式只验证解密。加密业务入口见第十三阶段。
5. 模型提交和查询需要匹配 `requestId` 和非空 `runId`。C7 页面按会话游标读取并按运行过滤。停止回执必须匹配 `requestId`、`runId` 且 `confirmed=true`。无法确认时保留未决状态。

## 第十三阶段客户端业务运行

`RS_MATRIX_MODE=client`，默认使用 `RS_MODE=observe`。试点继续使用 `pilot`。在已完成现场审批的环境中，设置 `RS_MODE=production`、`RS_ACTIVE_ROOMS`（非空且无重复的房间 ID 数组）、`RS_CONSUMER` 和试点所用的模型、C7 凭据。每个激活房间还需在 `RS_CONFIG_FILE` 中独立授权。例如以下 C1 房间允许两位智能体按提及回复，并允许回查提问人引用的本人消息。

```json
{
  "org": "demo",
  "rooms": {
    "!test:example.org": {
      "level": "c1",
      "encrypted": false,
      "agents": ["@ops:example.org", "@dev:example.org"],
      "client": {
        "version": 2,
        "members": ["@human:example.org"],
        "production": true,
        "proactive": false,
        "history": true
      }
    }
  }
}
```

- 每个账号有独立设备、同步游标和凭据。明文密码账号可省略 `device` 并指定 `firstBind:true`。首次生成的设备 ID 随账号持久化。服务端提供刷新令牌时，认证失效触发一次合并刷新，核实账号、设备并封存后重试。外部令牌文件由提供方更新。
- 换机时先让原设备同步自己的消息回声，核对事务号、设备、房间和内容摘要。存在未知回执时阻止换机。配置新 `device` 和原 `previousDevice`，验证新身份后清除旧可见范围、建立新基线。已签收的设备可移除 `previousDevice`。
- `client.proactive:true` 允许参与主动发言及任务认领仲裁。默认仅明确提及。变更授权时递增 `client.version` 并重启。`client.history:true` 仅对明文生效，按原账号、房间、线程及首次同步摘要校验引用。文件分析可用“请分析 file_id=…”指定完整 64 位 ID 或唯一的 12 位前缀。
- 加密业务使用单账号、单个 C2/C3 房间、固定设备和第十二阶段的 `RS_CRYPTO_FILE`。激活后解密正文进入业务库和获准的模型流程。文本、表态、附件均经 SDK 加密，附件密钥单独封存。解密失败暂停业务，最多保留 100 条、2 MiB 待解密事件，随接下来三次同步重试。仍失败时复核密钥、指纹和策略版本。仅支持迟到密钥恢复，尚需人工处理密钥丢失和设备信任变更。
- 账号异常和恢复写入结构化标准错误流，独立 PostgreSQL 监听 `LISTEN roomsense_client_alert` 可接收相同通知。载荷包含账号摘要和状态。断线期间按管理接口核对当前状态。
- 执行 `npm run verify:stage13` 和 `npm run bench:crypto`。后者使用 24 个临时 SDK 设备库、模拟密钥服务，10 台设备错峰握手，并让 4 个智能体在 10 个房间分别校验 20 台人类设备发送的 200 条消息。各房复用同一组设备。CPU 统计覆盖整个演练进程，峰值按批次采样。

## 本地验证

```powershell
npm ci
npm run typecheck
npm run build
npm test
npm run demo
```

demo 使用内存 PGlite、合成消息及模拟平台和回执，结束后数据丢弃。它将同一事务投递两次，读取任务信号，模拟受理后断网、按请求核账及跨页恢复，验证发言租约并用模拟回执激活任务。不会连接生产服务。

## 隔离环境观察模式

仅对已获授权的测试房间使用。准备空 PostgreSQL 数据库和允许发布目标组织、房间及密级主体的 JetStream 账号。使用预先配置的 ORG_EVENTS 流，核实单消息 TTL 和 ACL。数据库账号需要创建 sense schema、表及索引的权限。启动自动执行幂等建表，尚无存量版本升级。

复制 config.example.json 到部署目录，填入实际注册 ID、房间、密级、加密标识和全部智能体 MXID。一个进程服务一个组织和注册。每个 RS_*_FILE 指向受限的纯文本文件，配置和连接值也支持同名去掉 _FILE 后的环境变量。不要把真实配置和密钥提交到仓库。

```powershell
$env:RS_CONFIG_FILE = 'C:\secrets\room-sense.json'
$env:RS_HS_TOKEN_FILE = 'C:\secrets\hs-token'
$env:RS_DATABASE_URL_FILE = 'C:\secrets\postgres-url'
$env:RS_NATS_URL_FILE = 'C:\secrets\nats-url'
npm start
```

默认监听 127.0.0.1:8090，可用 RS_HOST 和 RS_PORT 修改。GET /healthz 仅表示 HTTP 进程存活。AS 使用 PUT /_matrix/app/v1/transactions/{txnId} 和 Bearer hs_token。收件事务提交后返回 200，摘要冲突隔离并返回 409，数据库异常返回 503。数据库中保存事件正文，需限制访问并在测试后按授权清理。

检查 sense.quarantine 的隔离原因、sense.attention_log 的规则评分和 sense.event_outbox 的积压。NATS 只传引用，发布失败退避重试，连续十次失败进入死信。核对权限和故障原因后执行 `npm start -- replay <msg_id>` 重新排队，正在运行的观察服务负责投递。

## 统一事件消费与恢复

首次部署只启用一个消费入口，不启动旧 im-bridge。默认保持原有发布模式。设置 `RS_CONFIG_FILE` 后运行 `npm start -- subjects` 输出当前组织、房间和密级对应的精确事件主体，无需访问数据库。为观察服务单独预建 ORG_EVENTS 拉取消费者，使用输出的完整过滤列表，显式 ACK、ack_wait 30 秒、max_deliver 5 次。设置 `RS_CONSUMER` 为该 durable 名称后启动。账号需有查询该消费者和拉取、确认消息的权限。配置不匹配时停止拉取并周期性重查，不修改已有流或订阅。

消费者对照本地发件箱核验主体、消息 ID 和引用内容。事务同时保存消费收据及各目标的观察结果，提交后才确认消息。普通和优先路径共用触发键。管理看板的评分审计展示消费结果。显式提及和候选仅供观察。当前观察路径按入箱后 20 秒判断候选是否过期，缺少入箱时间的引用按过期处理。同一发送者在时限内编辑尚未执行的普通文本时，重建待处理批次并保留原截止时间。已提交的请求失效后停止发送。

失败重投耗尽后核对日志及隔离记录。PG 不可用时隔离写入也可能失败，修复后可按下列查询核对已发布但未确认的消息，需结合消费者是否启用及积压排除正常等待。将 `$1` 绑定为当前组织。

```sql
SELECT o.msg_id, o.published_at
FROM sense.event_outbox o LEFT JOIN sense.consume_receipt r USING (msg_id)
WHERE o.payload->>'org' = $1 AND o.published_at IS NOT NULL AND r.msg_id IS NULL
ORDER BY o.published_at LIMIT 100;
```

运行 `npm start -- recover <msg_id>` 从本组织已发布的原始引用补记消费结果。重复执行不会新建触发记录，不刷新截止时间。未发布的死信仍用 `replay` 处理。

## 管理看板与本地检查

先运行 `npm run build`，再运行 `npm run demo:admin`。浏览器打开 http://127.0.0.1:8091/ 并输入终端显示的一次性演示环境令牌。此令牌在演示进程退出时失效。两个示例房间仅使用合成数据，Ctrl+C 退出后不保留状态。

观察服务只有在配置独立的 `RS_ADMIN_TOKEN_FILE` 或 `RS_ADMIN_TOKEN` 后才启动管理接口。使用至少 24 个字符的随机值，不复用 Matrix 令牌。管理端仅监听回环地址，端口由 `RS_ADMIN_PORT` 指定，默认 8091。该令牌具有整个配置组织的管理权限，没有多角色授权。房间列表、评分记录、议题来源及配额不返回聊天正文。阈值和房间每小时上限可改，观察模式及密级保持只读。配额设为 0 会拒绝主动发言。回评统计使用最近 10000 条有效旁听标注，结果不自动修改阈值。

`npm run inspect -- packages/room-sense/config.example.json room-sense/v1.5` 可离线检查 JSON、YAML、XML、INI 文本语法。限制 1 MiB UTF-8 文件，拒绝 YAML 别名、显式标签和 XML 文档类型声明。失败时仅报告固定错误码和可用位置。退出码 0 为语法通过，1 为解析失败，2 为文件或参数错误。可选的版本参数对带 rooms 字段的 JSON 和 YAML 返回独立的 findings，其他配置只检查语法。

## 验证范围

- I-05、I-20 的批量接口按组织和房间分组，每批最多 8 条，按事件修订和目标回填，缺失结果保留硬评分。演示使用模拟评分，真实小模型路由和 MUIR 样本尚未接入。
- I-06、I-08 使用明确标记，如 `【部署】决定：先灰度`、`【审批】待办：核对`、`【审批】已解决：已核对`。同标题同类型更新替代旧项。按线程每 20 条普通文本滚动收起旧闲聊，保留有权访问的当前决策和未决项。仅存引用与标题摘要，暂不推断自由对话中的隐含决议。
- I-16、I-61 对单次执行及可核实关联的同一任务跨 Run 累计计量，默认 40 轮、7200 秒、工具上限 0。可选 `task_token_limit` 控制任务 token。无法建立关联的新消息独立计量，真实用量依赖平台提供的计数。超限先封锁，只有匹配 Run 的远端确认才记为已停止。
- I-03b、I-13、F-04、F-13 已提供可注入的设备同步、互动路由、受控媒体读取和文件交付接口。设备由外部可信 SDK 和密钥库提供状态引用及解密结果。单进程逻辑分片为 256 个固定桶。密文摘要由适配器转换为 SHA-256 十六进制。调用方须按当前授权、会话、任务取消和租约绑定交付端口。未连接真实设备或平台，不允许明文降级。
- I-67 提供 [部署模板](../../deploy/)。先替换注册示例中的域名、账号命名空间、房间、地址和两枚独立令牌。外部 PG 与 NATS 由环境提供，使用 `rooms.json`、`hs_token`、`database_url`、`nats_url` 四个文件。Compose 设置 `RS_SECRETS_DIR` 后执行 `docker compose -f deploy/compose.yaml up --build`。Kubernetes 使用同名键的 Secret `room-sense` 和预构建镜像，单副本 Recreate。/healthz 检查存活，/readyz 检查 PG 可读，NATS 离线时可继续收件。未做集群实部署及压力测试。

## 第四至第七阶段的本地联调

在仓库根目录执行 `npm run scenario`。脚本在内存 PGlite 中初始化表，使用合成事件和模拟端口，退出即释放数据。第一组场景验证重复投递、提交应答丢失、分页恢复和任务认领。第二组验证明确引用日志、脱敏与 Markdown 回传。执行 `npm run e2e` 可覆盖更多故障分支。

- `plan` 按组织、房间、线程、代理和发送者归并消息。最后一条后等待 750 毫秒，从首条算起最多 1200 毫秒，每批最多 8 条。`workNext` 每次处理一页结果或执行一次投递，60 秒后可接管失效锁。连续 5 次异常进入 `review`，不再自动重发。可信控制字段 `followupMs` 支持最长 24 小时的追问等待，发送前检查用户补充。普通正文不执行控制串。
- 第五阶段由 `material` 组装最近可见消息、决策、未决项和附件证据。默认输入上限为 8000 个 UTF-8 字节，最多取最近 200 条授权消息。分析附件时应回复文件事件或明确写出唯一文件名。下载、提交和发出结果时检查权限，撤回或权限变化会阻断后续发送。附件索引默认 24 小时后失效。
- 第六阶段运行 `npm run build` 和 `npm run demo:admin`，打开 http://127.0.0.1:8091/ 并输入终端显示的临时令牌。管理端通过 Bearer 令牌鉴权。`GET /admin/overview?room=…` 返回文件状态、操作记录和计数，`GET /admin/metrics?room=…` 返回 Prometheus 文本指标。演示使用合成任务。
- 任务查询用 `GET /tasks?room=…&agent=…`。创建用 `POST /tasks`，JSON 包含 `room_id`、`agent_id`、`title` 和事件 ID 数组 `refs`。后续向 `/tasks/{id}/{action}` 提交相同房间和代理，`claim`、`progress`、`close`、`cancel` 分别附带 `claim_event_id`、`progress_event_id`、`evidence_event_id`、`reason`。前三项要求同房间代理的可见消息作为凭据。
- 第七阶段的 [模拟测试](test/phases.spec.ts) 注入收件重复、跨页字符、断线、失效锁、回执丢失和权限撤销。它们没有连接真实 Matrix、JetStream、AaaS 或 C7。部署模板还需在目标环境验证。

## 第八阶段的验证范围

执行 `npm run verify:stage8` 运行 [专项测试](test/stage8.spec.ts)。执行 `npm test` 运行全量回归。以下 28 项按上次评估分组，表中区分本地验证和仍需接入的环境。

| 任务 | 本轮实现 | 待核实条件 |
|---|---|---|
| I-03b-1、I-03b-2、I-03b-4 | `deviceVault` 分组织、代理和设备加密保存令牌、同步检查点及附件密钥描述符，PG 仅保存引用。设备空轮询不重复写入 | 可信 SDK 负责实际解密、验证设备和生成可恢复快照。密钥备份、轮换和废弃快照销毁需在目标介质验证 |
| I-05、I-06、I-20 | 软评分 HTTPS 适配，明确决议句式识别，依据正反样本扫描阈值并统计误报和漏报 | 评分服务的 /score 为内部模拟约定。待真实 MUIR 数据和模型校准，建议值不会自动生效 |
| I-10、I-53、I-55 | 单代理私聊可配置 `directMember`，普通文本编辑重组，引用优先查本地，缺失时按授权从 Matrix 取指定事件。发送前复核版本和远端摘要 | 远程回补仅限普通房间明确引用的文本，缺失时显示历史不完整 |
| I-11、I-15、I-18、I-68 | 可信成员快照、身份和密级校验，静默与输入状态保护，每日额度、停发开关、待核账恢复、脱敏指标和告警 | 需要权威成员源、平台累计计数及告警接收端。用量按 UTC 自然日统计，不估算缺报的 token |
| I-13、I-65、F-13 | Matrix 已读、输入、表情、线程文本和文件上传发送适配。加密房间缺少设备端口时拒绝明文投递 | 待真实账号、媒体服务、端到端加密和回执验证 |
| I-17、I-60、I-61 | 平台 HTTPS 传输与编解码分离，复用网关 C7 快照和增量客户端，匹配 Run、游标和完成原因，裁剪后换代，重新核对待确认的停止请求 | D1、D2、D3 未签收。未绑定 Run 的输出和无法确认成功的终态不会发送 |
| I-50、I-57 | [网关测试清单](gateway-tests.sha256) 固定原工程 28 个测试文件的 SHA-256，本次比对无差异。观察消费者使用独立 PostgreSQL 连接按组织和注册加互斥锁 | 待真实 PG 连接中断与 JetStream 消费者切换演练。互斥锁只约束采用同一协议的进程 |
| I-62、I-63 | 仅终态控制字段可设置等待或随机分段间隔，普通文本中的控制串原样保留，能放进单段的代码围栏整体发送 | `deliveryControl` 为待确认的内部契约，超长代码块按可见字符分段 |
| F-03、F-04、F-05、F-06、F-08 | 同名文件本地澄清、回复指定版本、密文校验后委托解密、访问审计、脱敏、64 KiB 分块解码及版本规则 | 解码前仍按文件限额缓冲。真实附件依赖 D4、D5 和 SDK 验证 |

### 执行与恢复

`workerCycle` 处理过期清理、停止核对、看门狗、规划和限量执行。AES-256-GCM 暂存绑定请求和用途，默认 24 小时到期。预约追问若接近到期，暂存至少保留至预约时间后 10 分钟，附件期限独立。普通时间线正文需数据库级保护。

## 运行模式与验证

- `RS_MODE` 默认为 `observe`。`npm start -- simulate` 在隔离的 PGlite 数据库执行合成场景。`pilot` 只允许一个未加密房间的显式回复，不传文件。`production` 允许指定未加密房间在授权范围内主动回复和处理文件。后两种模式会产生真实外部调用。
- 主动执行需完成下文所述收件、数据库和消费配置，设置 `RS_CONSUMER`、`RS_ACTIVE_ROOMS`（已配置房间 ID 的 JSON 数组）、`RS_KEYRING`、`RS_AUTH_ORIGIN`、`RS_AUTH_TOKEN`、`RS_MATRIX_ORIGIN`、`RS_AS_TOKEN`、`RS_PLATFORM_ORIGIN`、`RS_PLATFORM_TOKEN`、`RS_C7_ORIGIN`、`RS_C7_TOKEN`。生产模式另需 `RS_MEDIA_TOKEN`。模式和消费者名称直接设环境变量，密钥等使用同名 `_FILE` 文件。数据库停发触发器使用 PostgreSQL 14 及以上语法。
- 先核对 [服务适配](src/service.ts) 中的 `/authorize`、平台提交、查询、停止及 C7 契约，验证授权主体、到期时间、Run 归属及累计用量。未签收前保持观察模式。
- `npm run drill` 模拟提交与发言丢回执、重启和停发恢复。`npm run bench -- 500` 使用合成消息测入库、重复投递、批次耗时及内存采样。两者均使用 PGlite，目标环境容量需另测。
- [追踪矩阵](TRACEABILITY.md) 记录功能、验收编号、证据和缺口。运行 `npm run trace` 更新，`npm run trace -- --check` 检查与设计文档和测试位置是否一致。

## 第九阶段验证与回退

- `npm run verify:stage9` 验证三代理争用、过期租约、百条闲聊、上下文恢复、混合附件、身份隔离、大日志、模拟空闲恢复和 HTTP 探针。快照恢复的两秒指标从数据库就绪后开始。五分钟空闲通过模拟时间推进，实际桥接进程恢复仍需联试。
- 排队阶段撤回输入后，只重新规划未提交的有效消息，保留原截止时间。单凭消息相邻不能读取文件。发送后租约过期会保留已知回执，拦截后续分段和旧持有者认领，并在工作记录中说明原因。核查 `sent_part` 与远端事件后再决定后续操作，避免手工重复发送。
- `npm run verify:clean` 在临时目录按锁文件安装、类型检查、构建、模拟和全量回归，退出时清理临时目录。`npm run verify:image` 需要 Docker，在本机构建一次性镜像，在禁用外网的容器中执行模拟与专项测试，再移除该验证镜像。两种验证独立运行。
- Docker 存活探针 `/healthz` 验证进程可响应，Compose 健康检查及 Kubernetes 就绪探针 `/readyz` 验证数据库收件表可访问。总线或平台可用性需另查，不能通过这两个探针推断。
- 切换前记录旧镜像摘要、配置版本、消费者和未决请求。遇到重复投递、越权或异常积压时先停发，停止新消费者并核查在途请求及回执。确认数据库兼容后恢复旧镜像和对应配置，保持单消费者和观察模式，复查探针、待发箱和核账结果后再恢复放量。真实切换与回退尚待环境验证。

## 密钥和数据维护

以下子命令均以 `npm run maintenance -- ` 开头。先提供 `RS_CONFIG_FILE`，数据库操作另需 `RS_DATABASE_URL_FILE`。在受限目录操作，设备和业务分别供钥。密钥环格式为 `{"active":"k1","keys":{"k1":"<64位十六进制密钥>"}}`，读取 v1 旧数据时另设 `legacy` 指向对应旧密钥 ID。

1. `backup <新文件>` 用独立的 32 字节十六进制 `RS_WRAPPING_KEY` 加密密钥环。`restore <新文件>` 从 `RS_KEY_BACKUP_FILE` 验证恢复，输出含明文密钥，须限制访问。先演练恢复再轮换。
2. 停止写入，设置 `RS_NEW_KEY_ID` 后执行 `next <新文件>`，将 `RS_KEYRING_FILE` 切换到保留旧钥的新环。`rotate` 重加密数据库暂存。`snapshots <清单文件>` 重加密 `RS_VAULT_DIR` 中列明的快照，清单为含 agent、device、kind（token、sync 或 file）、ref 的 JSON 对象数组。核对所有副本和备份可恢复后再退役旧钥。
3. `snapshots <清单文件> --retire` 会删除通过认证、无引用且超过 `RS_SNAPSHOT_DAYS` 的快照，执行前停止写入并核实清单。普通 snapshots 命令会重加密，不用于预览。
4. `RS_RETENTION` 为 JSON 对象，可设 messageDays、taskDays、auditDays、executionDays，单位为天，省略的类别不清理。`retention` 预览计数，`retention --apply` 执行。正文清理跳过存在未完成工作的房间，任务只清理已关闭或取消的摘要，执行只清理终态残留，操作日志按龄删除。回执与去重记录保留。

管理端 `PUT /admin/control?room=…` 接收 `paused`、`daily_limit` 和可选的 `task_token_limit`。每日默认 200000 token，耗尽后抑制主动发言。停发同时拦截积压工作，解禁后旧消息不补发。`POST /admin/resume?room=…` 按 `id` 恢复未过期且尚未提交的准备工作，已有执行记录的工作仅在可安全核账时恢复。已进入网络的请求无法撤回。

## 当前边界

- 默认只启动 room-sense。gateway、behavior 和 im-bridge 来自原网关，保留基准测试和复用代码。不要并行启动旧 main、直接回帖或旧平台调用链。
- 观察入口支持 AS 收件、事件去重、时间线、撤回墓碑、回复与线程区分、规则评分和事件引用投递。设备明文合并只实现内部接口，未接真实 E2EE SDK。无密钥库时加密文件描述符隔离。评分权重是初始规则，未校准。
- 真实执行端口须显式启用。平台适配使用内部约定，日志筛选仅覆盖常见模式。真实敏感文件仍需单独审核。
- 统一事件消费者已接入观察模式，待真实 JetStream 联调。待接入真实 AaaS、C7、Matrix 发送和撤权链路，复核 D1/D2/D4。单元测试通过不代表 V1.5 的 51 条验收用例已签收。
