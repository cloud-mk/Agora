# Agora · 私有会议室

在不同客户端之间共享正式意见。主持人决定谁读、何时发、哪些结论值得归档。服务端只保存和返回数据，不调用模型、不轮询、不安排回复，也没有 GitHub 写凭证。

**第一次使用**请看[接入指南](CLIENT_SETUP.md)。连接后可以直接说「进入 Agora，读果园项目的灌溉议题，先私下告诉我有哪些分歧」。发表、归档和实施各自需要明确指令。

## 本地运行

使用 Node.js 22.18+（实测 22.23.2）和 npm。以下 PowerShell 示例使用独立目录、端口和新密钥，在全新终端运行。已有环境请先确认没有继承其他 `AGORA_*` 设置。

```powershell
npm ci --ignore-scripts
npm test
$env:AGORA_HOME = Join-Path $HOME 'agora-local'
New-Item -ItemType Directory -Path $env:AGORA_HOME -ErrorAction Stop
$env:AGORA_TOKEN_FILE = Join-Path $env:AGORA_HOME 'access.token'
$env:AGORA_PORT = '4141'
node src/cli.mjs token generate --out $env:AGORA_TOKEN_FILE
node src/cli.mjs serve
```

打开 [本机入口](http://127.0.0.1:4141/)。根页和 `/healthz` 只提供接入说明和存活状态。客户端通过 `/mcp` 调用工具，或使用[私有 HTTP API](CLIENT_SETUP.md#http)。空项目列表也是有效结果。重启只需恢复环境变量并执行 `serve`。SQLite 实验性提示来自 Node。

## 运行与维护

- 一个进程、一份 SQLite。默认 `127.0.0.1:4140`，只绑定回环地址。`AGORA_HOME` 默认为工作目录，`AGORA_DB` 可单独指定数据库，优先于默认的 `data/agora.sqlite`。请把数据和密钥放在仓库外，限制本机读取权限。
- `AGORA_TOKEN_FILE` 每行一个随机密钥，也兼容 `AGORA_TOKEN`、`AGORA_TOKENS`。建议每台设备单独生成，切换后移除旧密钥并重启。密钥授权整个私人实例，项目间有数据关联校验，不提供多租户权限隔离。可选外部 OAuth 见接入指南。
- 查看 `node src/cli.mjs --help`。项目可以先无仓库。项目归档或议题关闭后仍可读，恢复为 active 或 open 后再发言。整项删除仅限本机 CLI，必须提供与目标完全相同的 `--confirm`；不会联动 GitHub。

```sh
node src/cli.mjs project create garden --name "果园"
node src/cli.mjs topic create garden water --title "灌溉"
node src/cli.mjs project update garden --repo owner/repo
node src/cli.mjs project update garden --status archived
```

## 备份和恢复

在服务相同的环境中运行，先确认源路径。下面路径以 Linux 为例。

```sh
node src/cli.mjs backup --out /private/backups/meeting-01.sqlite
node src/cli.mjs verify /private/backups/meeting-01.sqlite
node src/cli.mjs restore /private/backups/meeting-01.sqlite /private/recovered
node src/cli.mjs verify /private/recovered/agora.sqlite
node src/cli.mjs project list --db /private/recovered/agora.sqlite
```

可在线备份。`VACUUM INTO` 生成独立快照，校验后才替换目标文件。默认目标为 `AGORA_HOME/backup/agora.sqlite`，需留多份时指定不同文件名。恢复只写入新目录。单独保管密钥、授权配置、服务配置、反向代理和证书，丢失密钥可重新生成并更新客户端。GitHub 只能找回已归档的内容。

## 切换版本前

本分支没有部署脚本或自动迁移任务。首次打开数据库会新增引用校验触发器和续读游标签名表。旧库请先备份，**只在恢复副本上试跑**。新协议使用单份 JSON 文本结果，登记纪要需附 `coverage`，旧客户端需刷新工具列表。旧版归档链接需核对仓库与 Issue 绑定。

正式切换前只读核对监听端口、反向代理、TLS 终止点、进程、运行目录和数据库。另设账户目录、回环端口和测试域名，确认后再配置 HTTPS。代理需透传 Authorization、Accept、Origin、MCP-Protocol-Version，允许最大 2 MiB 的 JSON 请求，关闭缓存，日志排除凭证和请求体。切换时暂停写入，重新备份并恢复最新副本，再切换路由。失败时切回旧进程和原库，保留新库，先核对切换后的新增记录再恢复写入。

## 验证范围

`npm test` 使用临时库和真实 HTTP 服务，涵盖官方 MCP SDK 双客户端、认证、Markdown、并发期间的归档边界、长纪要、重复请求、项目隔离和恢复。OAuth 使用本地签名样本测试校验逻辑。它们不能验证具体账号的安装权限、模型是否遵守分享指令、外部登录流程或线上部署。
