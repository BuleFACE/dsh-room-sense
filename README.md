# dsh-room-sense（已归档）

> **本仓已于 2026-12-17 归档（archive，未删除），不再接受提交。** Room Sense 相关设计与实现已拆分到下列两处，本仓仅保留历史快照。

## 现在去哪看

- **设计文档 / 组件规格**：私有仓 [`BuleFACE/dsh-design`](https://github.com/BuleFACE/dsh-design)，路径 `components/room-sense/`。设计基线 V1.4、技术方案 V2.4、手册 V1.1、评审记录与架构图迁入该路径；迁入是否完成以 dsh-design 仓内为准。
- **实现包骨架**：聊天网关仓 [`BuleFACE/dsh-matrix-gateway`](https://github.com/BuleFACE/dsh-matrix-gateway) 的 `packages/room-sense`。Room Sense 定位为 Matrix 房间与智能体之间的命令形态翻译中介，不是完整推理型场务智能体；实现归落地工作清单批次，本仓不含代码。

## 归档说明

- 归档快照指向提交 `2824acf`（2026-12-08，V1.4 / V2.4 / V1.1 + 架构图 v1.4），归档 tag：`archive/dsh-room-sense-2026-12-17`。
- 外部贡献者 PR #1（`docs/room-sense-v1.5`，贡献者 zhenchua）归档时仍为 open，未合并、未关闭；后续处理见 dsh-design 评审记录。
- 已知未闭合契约（m.file 双向文件传递、cardType 卡片边界、组织 / 管家 / 成员信息来源）在迁入 dsh-design 时标注为未闭合项，详见归档快照内文档检索结论。
