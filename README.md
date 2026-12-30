# llm-proxy (`llmp`)

跨平台 CLI 工具（Windows / macOS / Linux），在**完全不修改 Clash Verge Rev 任何配置**的前提下，为本地 AI Agent 提供独立出口、真实地区验真与防封熔断代理控制：

- **Antigravity**：默认仅允许 `US`（校验 Google/Gemini 解锁），监听 `127.0.0.1:17891`
- **Codex**：默认仅允许 `JP`（校验 OpenAI 解锁），监听 `127.0.0.1:17892`
- **Claude Code**：默认允许 `US` / `JP` / `SG`（校验 Anthropic 解锁），监听 `127.0.0.1:17893`

## 解决的核心痛点

1. **AI 节点与日常上网解耦**：不再因为切美国/日本节点而拖慢 YouTube 或打乱 Clash Verge 原有白名单/直连规则。
2. **识别真实出口地区**：并发校验机场节点的实际出口 IP、Cloudflare / OpenAI / Claude 看到的 `loc` 以及 Google Gemini 可达性，自动剔除“标日本实为 HK IN”等地区不符或被禁用区域（`HK`、`MO`、`CN`、`RU`）的节点。
3. **防封号锁死与熔断（Fail-Closed）**：每个 Agent 固定绑定单一已验真节点（禁止自动测速乱跳）；一旦节点失效、被外部误切或出口跨国漂移，默认立刻切至 `REJECT` 并仅掐断该 Agent 的活跃连接，避免账号因 IP 异常跳变触发风控。

## 架构：旁路副内核模式（Sidecar Mode，默认）

`llm-proxy` 仅**只读**解析 Clash Verge Rev 当前激活订阅的 YAML 提取真实机场节点（自动过滤流量/到期/官网等伪节点），复用内置 `verge-mihomo`（或系统 `mihomo`）拉起一个轻量、完全隔离的副内核进程（无 TUN、无系统代理、`dns.enable: false`、`ipv6: false`、`find-process-mode: off`）：

```text
[浏览器 / YouTube / 日常软件] ──▶ 原 Clash Verge（配置 0 改动，规则完全原样）

[Antigravity]  ──▶ llmp 副内核 127.0.0.1:17891 ──▶ LLM-Antigravity (固定实测 US)
[Codex CLI]    ──▶ llmp 副内核 127.0.0.1:17892 ──▶ LLM-Codex       (固定实测 JP)
[Claude Code]  ──▶ llmp 副内核 127.0.0.1:17893 ──▶ LLM-Claude      (固定实测 US/JP/SG)
[probe/guard]  ──▶ llmp 副内核 127.0.0.1:17896..17899 ──▶ 隔离探测池（0 干扰活跃连接）
[控制 API]      ──▶ llmp 副内核 127.0.0.1:19097 (随机 secret 鉴权)
```

> 仍保留可选的 `mode: override`（Clash Verge Rev Global Extend Script 链式覆写模式，可通过 `llmp init --mode override` 启用），但默认推荐零侵入的 `sidecar` 模式。

## 核心特性

- **零改动 Clash Verge Rev**：不写入 `Script.js`、不重载 Clash Verge、不占用其 `7897`/`9097` 端口。
- **机场伪节点自动过滤**：自动排除 `剩余流量`、`套餐到期`、`官网最新地址`、`→ ... ←` 等信息项，以及 `DIRECT`、`REJECT`、`LLM-*`。
- **多端点真实出口验真**：并发探测 `cloudflare.com/cdn-cgi/trace`、`chatgpt.com/cdn-cgi/trace`、`claude.ai/cdn-cgi/trace` 与 `gemini.google.com`（支持 `maxHeaderSize: 65536` 避免超长响应头报错）；自动剥离 `[HK IN]` / `[US IN]` 入口标签以准确比对声称地区与实际出口。
- **防封号守护（`llmp guard`）**：
  - 默认 `failover: reject`（最安全）：发现异常立即切 `REJECT` 并关闭对应 Agent 连接。
  - 可选 `failover: same-country`：超过 `cooldownMinutes`（默认 `720` 分钟）冷却后，仅在**同一允许国家**的缓存节点里实测复检通过后切换；若备选也失败则回退 `REJECT`。
  - 同国 IP 变化仅记录日志，不断开当前会话。
- **跨平台支持**：支持 Windows（Named Pipe / `verge-mihomo.exe`）、macOS（Unix Socket / App bundle）、Linux（Unix Socket / `mihomo`）。
- **Antigravity 桌面端友好**：自动探测常见安装路径（`Antigravity.exe` / `Antigravity IDE.exe`），注入环境变量与 `--proxy-server`，并以 `detached` 模式独立拉起——终端窗口可随时关闭。

## 环境要求

- **Node.js >= 20**（已在 Node 22 实测）
- **Clash Verge Rev**（或独立 `mihomo` 可执行文件）

## 安装与构建

```bash
npm install
npm run build
npm link   # 可选：在项目目录下执行，全局注册 `llmp` 与 `llm-proxy` 命令
```

## 快速上手

```bash
# 1. 初始化 ~/.llm-proxy/config.yaml 并从 Clash Verge 订阅（只读）生成副内核配置
llmp init

# 2. 启动隔离副内核（后台常驻，Clash Verge 保持 100% 不动）
llmp daemon start

# 3. 体检：检查内核、订阅、控制端口、探测组、Agent 组与可用节点数
llmp doctor

# 4. 隔离探测节点真实出口（可加 --filter 按正则筛选）
llmp probe
llmp probe --filter "日本|美国"

# 5. 查看合规节点并锁定各 Agent
llmp nodes --agent codex
llmp pin codex "<实测 JP 节点名>"

llmp nodes --agent claude
llmp pin claude "<实测合规节点名>"

llmp nodes --agent antigravity
llmp pin antigravity "<实测 US 节点名>"

# 6. 查看状态与启动 Agent
llmp status
llmp run codex
llmp run claude
llmp run antigravity

# 7. 开启防漂移熔断守护
llmp guard --once
llmp guard --interval 300
```

## 各 Agent 使用说明

### Antigravity（桌面应用 / IDE）

- `llmp run antigravity` 会自动查找安装路径（Windows 下如 `%LOCALAPPDATA%\Programs\Antigravity\Antigravity.exe` 或 `Antigravity IDE.exe`），自动附加 `--proxy-server=http://127.0.0.1:17891` 与代理环境变量，并以 **detached** 模式启动，命令返回后可直接关闭终端。
- 如需启动特定版本（例如 **Antigravity IDE**），可直接在 `~/.llm-proxy/config.yaml` 中设置 `agents.antigravity.defaultCommand`，或运行：
  ```powershell
  llmp run antigravity -- "$env:LOCALAPPDATA\Programs\Antigravity IDE\Antigravity IDE.exe"
  ```
- 也可在 Antigravity 设置中手动将 `http.proxy` 设为 `http://127.0.0.1:17891`（使用前确保 `llmp daemon start` 正在运行）。

### Codex / Claude Code（CLI）

- 前台运行并自动注入独立端口环境变量（含 `NO_PROXY=localhost,127.0.0.1,::1`）：
  ```bash
  llmp run codex
  llmp run claude -- --help
  ```
- 如需在当前 Shell 中手动导出变量：
  ```bash
  llmp env codex --shell powershell
  llmp env claude --shell bash
  ```

## 命令一览

| 命令 | 说明 |
| :--- | :--- |
| `llmp init [--mode sidecar\|override]` | 初始化 `~/.llm-proxy/config.yaml` 并生成运行配置 |
| `llmp daemon start\|stop\|restart\|status` | 启停/重启/查看隔离副内核进程状态 |
| `llmp sync` | 重新只读解析订阅并热重载副内核（或重新生成 override 脚本） |
| `llmp doctor` | 体检内核、订阅、控制器、探测组、Agent 组与节点数 |
| `llmp probe [-f regex] [-c n] [-t ms]` | 通过隔离 `LLM-Probe-*` 端口并发验真节点真实出口 |
| `llmp nodes [-a agent] [--country CC]` | 查看缓存中符合条件或指定国家的已验真节点 |
| `llmp pin <agent> <node> [--force]` | 将 Agent 锁死到单个已验真节点 |
| `llmp reject <agent>` | 手动触发 Fail-Closed `REJECT` 并关闭该 Agent 活跃连接 |
| `llmp unpin <agent>` | 移除某 Agent 的绑定记录 |
| `llmp status` | 查看所有 Agent 的绑定节点、实时状态、出口 IP/国家与稳定时长 |
| `llmp env <agent> [--shell ...]` | 输出 `bash`/`zsh`/`powershell`/`fish`/`cmd` 环境变量脚本 |
| `llmp run <agent> [--skip-check] -- [args...]` | 安全检查后注入独立代理端口启动 Agent |
| `llmp guard [--interval sec] [--once]` | 定时巡检并在漂移/失效时执行 Fail-Closed 熔断 |

## 配置与运行时目录

默认位于 `~/.llm-proxy/`（可通过环境变量 `LLM_PROXY_HOME` 覆盖）：

- `config.yaml`：主配置（模式、端口、允许/禁用国家、解锁要求、熔断策略、域名与进程列表）
- `state.json`：节点绑定状态、探测缓存与最近 200 条审计事件
- `runtime/`（`sidecar` 模式）：`mihomo.yaml`、`mihomo.pid`、`mihomo.log`、`Country.mmdb`
- `generated/clash-verge-override.js`（仅 `override` 模式）

## 开发与测试

```bash
npm run typecheck
npm run build
npm test
```

## 版本

- **v0.1**：初始版本，支持零改动 Clash Verge Rev 的 `sidecar` 默认模式、可选 `override` 模式、三大 Agent 独立出口、真实地区验真、Fail-Closed 防封守护与跨平台 detached GUI 启动。
