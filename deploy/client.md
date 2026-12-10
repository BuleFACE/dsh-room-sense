# 令通独立客户端交付手册

本手册只在 RoomSense 一侧操作。默认交付为观察模式。真实令通、模型平台、C7 以及 Linux ARM64 需要分别验收。测试结果见[追踪矩阵](../packages/room-sense/TRACEABILITY.md)。普通账号、加密观察和试点权限见[运行配置](../packages/room-sense/README.md)。

## 开发机检查

在工程根目录使用 Node.js 24。首次安装需要 npm 和 SDK 原生库下载源。SDK 版本锁定在 `@matrix-org/matrix-sdk-crypto-nodejs@0.7.0`，原生文件须与构建平台匹配。可按[官方发布](https://github.com/matrix-org/matrix-rust-sdk-crypto-nodejs/releases/tag/v0.7.0)核对摘要。不要跨架构复制 node_modules。

```sh
npm ci
npm run typecheck
npm run build
npm run verify:protocol
npm run trace -- --check
npm test
```

独立数据平面演练额外要求 `RS_TEST_PG_BIN` 指向含 initdb、pg_ctl、postgres 的目录，`RS_TEST_NATS_BIN` 指向 nats-server 可执行文件。运行 `npm run verify:infra`，只使用随机回环端口、随机凭据和临时目录。成功输出 `PG_EMPTY_REPLAY_AND_ROLE_OK` 和 `NATS_TTL_DEDUP_ACK_AND_DENY_OK`。测试主动尝试跨组织发布，服务端应记录一次权限拒绝。本地实测为 Windows x64、PostgreSQL 17.12 和 NATS Server 2.15.3，Compose 使用的 Linux 镜像须单独复验。

## 准备隔离环境

1. 在可信准备机配置 `RS_CONFIG_FILE`，只列已批准的房间和普通账号。设 `RS_SECRETS_DIR` 为仓库和离线包之外的全新绝对目录。使用模板默认消费者 `RS_CLIENT`。执行 `npm run client:infra -- prepare` 一次。它生成随机独立凭据、数据库角色脚本、JetStream ACL、密钥环和房间清单。已有目录拒绝覆盖。不要把准备目录放入版本库或镜像。
2. 在 `client/accounts.json` 写入账号与设备清单。凭据文件引用使用容器内路径，例如 `/run/client/ops-password`。通过独立保密通道把目录交付给目标主机。`bootstrap` 包含数据库初始口令和 NATS 管理凭据，禁止挂给业务服务。`nats.conf` 含敏感口令，须按密钥文件保护。按镜像实际 UID 设置最小读取权限，RoomSense 容器的 node 用户需要读取 `client` 和初始化所用 `nats_bootstrap`，数据库容器的 postgres 用户需要读取 `pg_root`、`init.sql`，NATS 进程需要读取 `nats.conf`。不用全局可读权限解决挂载失败。
3. 数据库、总线仅接入独立 Compose 网络，不发布到宿主机。初始角色是独立 roomsense 库的非超级用户所有者。初始化命令只建立缺失的流和拉取消费者，核验消息 TTL、七天保留、精确主题、显式确认、30 秒超时及最多五次投递。已存在但策略冲突时终止，禁止直接覆盖或删除共享流。变更名单、房间或密级后须重新审查主题、ACL 和消费者配置。
4. 对现有独立设施可选 `npm run client:infra -- render` 创建新 NATS 配置文件，需要 `RS_NATS_CONF`、`RS_NATS_BOOTSTRAP_FILE`、`RS_NATS_PASSWORD_FILE`。运行 `npm run client:infra -- init` 需要数据库 URL、NATS URL、初始化凭据及房间清单，应用使用 `RS_NATS_USER=roomsense` 和自己的 `RS_NATS_PASSWORD_FILE`。模板的专用内网连接不应直接暴露到公共网络。

## 构建、离线启动与回退

构建机需要 Docker Buildx、ARM64 原生构建节点或已配置的模拟器、镜像仓库及 SDK 下载源。使用全新输出目录和唯一版本号。构建会验证镜像架构，断网运行模拟与 SDK 演练，然后导出业务、PostgreSQL、NATS 镜像和清单。保留上一版通过测试的完整目录和数据库、密钥库的配套备份。

```sh
npm run client:release -- pack ./rs-v12 v1.5-stage12
npm run client:release -- verify ./rs-v12
```

目标机需要 Linux ARM64、Node.js 24、Docker 及 Compose v2。先用独立可信渠道提供的摘要核对 manifest.json，再据其核验脚本和归档。设置 `RS_MATRIX_ORIGIN` 和 `RS_SECRETS_DIR`。使用已有可信 HTTPS 入口，内网 CA 须按现场证书策略挂载并受信任。离线指镜像导入不依赖公网，启动后仍须能访问既有 Homeserver。

```sh
node ./rs-v12/client-release.mjs verify ./rs-v12
node ./rs-v12/client-release.mjs load ./rs-v12
node ./rs-v12/client-release.mjs start ./rs-v12
node ./rs-v12/client-release.mjs probe ./rs-v12
node ./rs-v12/client-release.mjs restart ./rs-v12
```

记录镜像 ID、启动时间、两种探针、同步游标恢复、积压和真实用户端独立收发情况。就绪探针只验证同步与数据库。业务发言还需要另行验收授权、总线和模型链路。

回退前停发并核账。核对上版的数据库、密钥库和依赖镜像兼容性后，用上版目录执行 `load`、`rollback`、`probe`。回退仅重建 RoomSense 应用，保持观察模式，不替换运行中的数据库和总线。存在不兼容变更时先在隔离副本恢复备份，禁止盲目切换。不要执行带 `-v` 的 Compose 清理。

## 现场回执

```sh
node ./rs-v12/client-release.mjs record ./evidence-text text "$RS_BUILD_ID"
node ./rs-v12/client-release.mjs check ./evidence-text
```

`RS_BUILD_ID` 取清单中应用镜像的 `sha256:` 加 64 位小写十六进制摘要。范围可选 `text`、`media`、`encryption`、`platform`、`arm64`。每个范围用独立目录。首次生成的 evidence.json 全部为 pending，尚不能通过检查。

填写脱敏账号、设备、复核人摘要和所有权代次。每个用例存同名的脱敏 `<编号>.receipt` 文件，填入其 SHA-256 和实际结果。不得包含房间正文、凭据、原始游标或附件密钥。只有已通过的用例填 passed。检查命令验证范围、编号及文件完整性，不验证签署人身份，不授予生产权限。保留现场复核及审批原件。任何越权、错号、重复发送或明文风险立即停发并核账。
