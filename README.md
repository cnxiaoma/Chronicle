项目名称：Chronicle — 一个拥有持久记忆的研究 Agent
赛事：Archil Holiday Hackathon（2026 年 12 月 3 日 – 12 月 14 日）
文档版本：v1.0
日期：2026-12-08

1. 项目概述

1.1 一句话定位

Chronicle 是一个会记住上次发现的 Agent——它把知识库持久化在 Archil 磁盘上，每次运行先读取已有记录、只补充增量、再写回，从而在多次独立调用之间积累知识。

1.2 解决的问题

主流 Agent 是无状态的：每次运行都从零开始，无法积累。要让 Agent 真正"越用越聪明"，必须给它一个跨调用存活的记忆载体。Chronicle 用 Archil 的持久化磁盘解决这个问题。

1.3 与赛事要求的契合

Archil 的核心能力是"沙箱 + 持久化磁盘"，本项目的设计让这两项能力成为核心而非装饰：

Archil 能力	Chronicle 的使用方式
持久化磁盘（keep files between calls）	知识库存储载体，跨运行保留
Serverless tool calls（disk.exec()）	一次性抓取/处理命令，用完即走
AI SDK 集成（createDiskTools）	把文件系统作为 Agent 工具
沙箱隔离	隔离执行 AI 生成的代码

1.4 核心设计原则

1. 记忆可见：Agent 的每次增量都落到磁盘，可被外部检查

2. 幂等增量：重复运行不产生重复记录

3. 可复现：一条命令即可跑通

4. 故障不崩：数据源失败不影响主流程

2. 系统架构

2.1 组件分层

┌────────────────────────────────────────────┐
│              CLI 入口 (src/index.ts)          │
│         npm start -- --topic="..."           │
├────────────────────────────────────────────┤
│          编排层 (src/pipeline.ts)            │
│   读记忆 → 抓数据 → LLM 归纳 → 写回 → 记日志    │
├──────────────┬──────────────┬──────────────┤
│  数据源层     │  Agent 层     │  存储层       │
│ sources.ts   │  ai-sdk +    │  Archil      │
│              │  createDisk  │  Disk        │
│              │  Tools       │              │
├──────────────┴──────────────┴──────────────┤
│        Archil 平台（Disk + Sandbox + exec）    │
└────────────────────────────────────────────┘

2.2 数据流

[启动] → 设好环境变量 → 获取 disk 句柄
   ↓
[读取] 读 /notes/knowledge.jsonl，解析已有 id 集合
   ↓
[抓取] disk.exec() 抓数据源 → /notes/raw.json
   ↓
[归纳] 交给 LLM（带 createDiskTools），只保留新 id 条目
   ↓
[写入] 追加到 knowledge.jsonl + 追加 changelog.md
   ↓
[日志] 记录本次新增条数 → 输出到终端

2.3 目录结构

chronicle/
├── src/
│   ├── index.ts          # CLI 入口
│   ├── pipeline.ts       # 主编排流程
│   ├── knowledge.ts      # 数据类型与 KB 路径约定
│   ├── sources.ts        # 数据源抓取（serverless exec）
│   └── smoke.ts          # 冒烟检查
├── .env.example
├── package.json
├── tsconfig.json
├── README.md
└── LICENSE

3. 数据设计

3.1 知识库格式（JSONL）

选用 JSONL（一行一条 JSON），原因：天然可追加、易去重、易流式读取。

路径：/notes/knowledge.jsonl

3.2 Finding 数据结构

字段	类型	说明	必填
id	string	稳定唯一标识，用于去重（如内容 hash 或来源 URL 的 hash）	✓
date	string	ISO 8601 日期	✓
title	string	标题	✓
summary	string	摘要	✓
source	string	来源链接	✗

3.3 去重策略（核心）

• 主键：id 字段

• 生成方式：优先用来源 URL 的稳定 hash（URL 天然唯一）；无 URL 时用 title + summary 的 hash

• 判定逻辑：新条目的 id 不在已有集合中 → 保留；已存在 → 丢弃

• 实现：LLM 负责语义归纳，去重由代码层强校验兜底（不能只靠 prompt）

3.4 辅助文件

文件	用途
/notes/knowledge.jsonl	主知识库
/notes/changelog.md	变更日志，每次追加「日期 + 新增条数」
/notes/raw.json	数据源原始输出（临时）
/notes/errors.log	错误日志

4. 关键技术选型

层面	选型	理由
语言	TypeScript	Archil 官方 SDK 最成熟（npm disk）
LLM 接入	Vercel AI SDK	Archil 有官方 AI SDK 集成
Archil 集成	@archildata/ai-sdk 的 createDiskTools	官方 drop-in 工具
运行时	Node.js 22.19+	官方 SDK 最低要求
数据源	GitHub Search API	免费、无需 key、数据结构清晰

5. 模块设计

5.1 knowledge.ts —— 类型与约定

职责：定义数据结构与路径常量。

export type Finding = {
  id: string;        // 稳定唯一标识
  date: string;      // ISO 日期
  title: string;
  summary: string;
  source?: string;
};

export const KB_PATH = "/notes/knowledge.jsonl";
export const CHANGELOG_PATH = "/notes/changelog.md";
export const ERROR_LOG_PATH = "/notes/errors.log";

// 解析已有 id 集合（去重依据）
export function parseExistingIds(jsonl: string): Set<string> { /* ... */ }

// 生成稳定 id
export function makeId(f: Pick<Finding, "source" | "title" | "summary">): string { /* ... */ }

5.2 sources.ts —— 数据源层

职责：用 serverless tool call 抓数据，体现 Archil 按调用计费的特性。

export async function fetchLatest(disk: any, topic: string) {
  const url = `https://api.github.com/search/repositories?q=${encodeURIComponent(topic)}&sort=updated`;
  const res = await disk.exec(
    `curl -sL -H 'Accept: application/vnd.github+json' '${url}' -o /notes/raw.json`
  );
  if (res.exitCode !== 0) throw new Error(`fetch failed: ${res.stderr}`);
  return JSON.parse(await disk.readFile("/notes/raw.json")).items ?? [];
}

设计说明：disk.exec() 即 Archil 的 serverless tool call——针对磁盘跑一次性命令、不留驻机器。

5.3 pipeline.ts —— 主编排

职责：串起完整闭环。

import * as archil from "disk";
import { generateText, isStepCount } from "ai";
import { createDiskTools } from "@archildata/ai-sdk";
import { KB_PATH, CHANGELOG_PATH, ERROR_LOG_PATH, parseExistingIds } from "./knowledge";
import { fetchLatest } from "./sources";

export async function run(topic: string) {
  const disk = await archil.getDisk(process.env.DISK_ID!);
  const tools = createDiskTools(disk);

  // 1. 读记忆
  const existing = parseExistingIds(await disk.readFile(KB_PATH).catch(() => ""));

  // 2. 抓数据（失败不影响主流程）
  let items: any[] = [];
  try {
    items = await fetchLatest(disk, topic);
  } catch (e) {
    await disk.append(ERROR_LOG_PATH, `${new Date().toISOString()} ${e}\n`);
  }

  // 3. LLM 归纳（只保留新 id）
  const { text } = await generateText({
    model: "anthropic/claude-sonnet-4.6",
    prompt: `你是 Chronicle。
已有 ${existing.size} 条记录。
以下新素材：${JSON.stringify(items).slice(0, 20000)}
规则：
1. 只保留 id 不在已有集合中的条目。
2. 用追加方式写入 ${KB_PATH}，不改动已有行。
3. 在 ${CHANGELOG_PATH} 追加一行：日期 + 新增条数。
输出本次新增条数。`,
    tools,
    stopWhen: isStepCount(20),
  });

  console.log(text);
}

注意：existing 集合在代码层再校验一次，防止 LLM 漏判。

5.4 index.ts —— CLI 入口

import { run } from "./pipeline";
const topic = process.argv.find(a => a.startsWith("--topic="))?.split("=")[1]
  ?? "MoonBit 生态动态";
run(topic).then(() => console.log("✅ Chronicle run done"));

5.5 smoke.ts —— 冒烟检查

职责：一条命令验证"磁盘可达 + LLM 可达"。

6. 环境与配置

6.1 环境变量

# .env.example
ARCHIL_API_KEY=
ARCHIL_REGION=aws-us-east-1
DISK_ID=
AI_GATEWAY_API_KEY=

6.2 依赖安装

npm install disk ai @archildata/ai-sdk
npm install -D tsx typescript @types/node

6.3 package.json scripts

{
  "scripts": {
    "start": "tsx src/index.ts",
    "smoke": "tsx src/smoke.ts"
  }
}

7. 错误处理与边界

场景	处理
数据源不可达	try/catch 兜底，写 errors.log，主流程继续
LLM 调用失败	重试 1 次，仍失败则退出并保留原 KB 不变
KB 文件不存在	catch(() => "") 视为空库
写入中断	追加语义天然保证已有行不被破坏
重复条目	代码层 id 校验兜底（不依赖 LLM）

8. 验收标准

编号	标准	验证方式
A1	基于 Archil（disk + serverless tool call）	代码审查
A2	公开 GitHub 仓库 + 完整 README	链接可访问
A3	公开 YouTube 演示视频	链接可看（Unlisted 可）
A4	X 帖子（@archildata + #ArchilHolidayHack）	帖子在线
A5	干净环境一条命令跑通	按 README 三步复现
A6	连续跑两次，第二次仅输出增量	终端输出对比
A7	反复运行不产生重复记录	检查 JSONL 无重复 id

A6 是核心亮点——它是证明"持久化记忆"能力的最直接证据。

9. 开发计划

阶段	时间	交付物
D1	12/7	磁盘读写验证，disk.id 入 .env
D2	12/8	记忆循环（读→写）
D3	12/9	增量去重（第二次只输出 diff）
D4	12/10	真实数据源 + 容错
D5	12/11	工程化，一条命令跑通
D6	12/12	四件套（仓库/视频/X 帖）
D7	12/13–14	回归测试 + 提交

10. 风险与缓解

风险	影响	缓解措施
时间紧（仅 7 天）	高	极简设计，核心循环优先，砍掉一切非必要功能
平台锁定	中	项目强依赖 Archil，基本只能投本场；不追加其他赛事
Free 额度耗尽	中	每月仅 1 vCPU-hour + 1000 tool calls；测试时限制调用次数
SDK API 变动	中	方法名以官方类型提示为准，不硬编码猜测
LLM 去重不准	中	代码层 id 强校验兜底

11. 附录

11.1 Archil 平台要点

• 定位："The serverless runtime for intelligence"——为 AI 提供沙箱和持久化磁盘

• 沙箱：Firecracker microVM，空闲 30 分钟暂停（保留内存），单会话最长 24 小时

• SDK：TypeScript（disk）与 Python（archil）

• AI SDK 集成：createDiskTools() 把文件系统作为 Agent 工具

11.2 参考资料

• Archil 官网与文档：archil.com

• 赛事页：archil.com/holiday-hackathon

• Vercel AI SDK 文档（generateText / stopWhen）

附：文档说明

这份设计文档的代码骨架为结构示意，具体 API 方法名（getDisk / readFile / append / exec 等）请以 disk 包的实际类型定义为准——这是我在方案中反复强调的一点，避免你按猜测的接口名开发踩坑。

