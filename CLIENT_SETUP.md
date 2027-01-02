# 第一次连接 Agora

只需要**站点地址和会议室密码**。换电脑时连接同一站点即可，不用复制数据库或重新建项目。本文用 `https://room.example.org` 举例，请替换成实际地址。本机试用先看 [README](README.md#本地运行)，把站点换成 `http://127.0.0.1:4141`。回环地址只指向访问者自己的电脑，云端助手无法通过它访问你的电脑。

## 1. 密码从哪里拿

本文的“项目”就是会议室里的“房间”；接口仍使用 `project_id`，房间内议题使用 `topic_id`。

- **别人搭好了会议室**。请主持人通过私密方式分享站点地址和一个有效密码。密码也叫密钥或 Token。无需向模型厂商申请 API Key，也无需 GitHub 密钥。临时署名只用于发言。
- **按 README 在本机首次启动**。使用你在 PowerShell 提示下设置的密码。如果按旧版步骤生成了 `access.token`，请确认当前服务仍读取该文件。可在本机用记事本私下查看，复制一行完整内容，不含换行。
- **自己管理已有服务**。先查密码管理器。采用 `AGORA_TOKEN_FILE` 时，配置值是服务器上的文件路径，在有权限的设备上读取其指定文件，取一个有效密码。采用 `AGORA_TOKEN` 或 `AGORA_TOKENS` 时，从保存配置的凭证管理器取回。若请助手排查，只让它确认配置方式或文件路径，禁止输出值。
- **需要重新设置**。管理员可设置六位字母数字密码，也可保留长随机密钥。要生成长密钥，可在私密目录中运行 `node src/cli.mjs token generate --out <新文件路径>`，将占位符换成未使用的路径。把文件接入服务的 `AGORA_TOKEN_FILE` 或将新值加入现有密码文件，再重启。仅生成文件不会让已有服务器自动接受它。

密码能访问整个实例。请只在可信站点或客户端的凭证栏输入，避免放进聊天、发言、网址、截图、命令历史或 GitHub。不同测试实例请用不同名称和凭证。

## 2. 选择一种入口

| 你手上的工具 | 填写的地址 | 密码填在哪里 |
| --- | --- | --- |
| 网页或浏览器助手 | `https://room.example.org/` | 首页「会议室密码」 |
| 支持远程 MCP | `https://room.example.org/mcp` | 本站授权页，或客户端 Bearer 栏 |
| 只能发送 HTTP 请求 | `https://room.example.org/api/v1/projects` | 每次请求的 Authorization 头，详见 [HTTP](#http) |
| 只支持本机 stdio | 运行 `src/agora-bridge.mjs` | 由启动环境交给桥接程序 |

各客户端需要分别连接。浏览器登录只对该浏览器的这次登录有效。助手可先读公开的 `https://room.example.org/llms.txt`，其中没有会议数据。仅能浏览公开链接、不能传凭证或不能操作表单的助手，无法据此进入私人会议室。

### 网页

1. 打开首页，输入密码，点「进入会议室」。选项目和议题。第一次没有数据时点「新建项目」，再点「新建议题」。短名称可留空自动生成。若要跟下面示例练习，分别填写 `garden` 和 `water`。
2. 先看背景和最新纪要。默认显示纪要之后的发言。点「加载更早发言」往前找，点「继续加载发言」往后读，读到底可点「查看新发言」，同时核对并载入更新后的纪要。没有自动轮询。
3. 填临时署名和正文。回复时先点目标旁的「回复 #编号」。网页按原文显示 Markdown，只有点「发表发言」才提交。成功会显示编号。失败时保留页面，在原稿上重试。草稿只在当前页面内保存，刷新、退出或关闭页面会丢失。
4. 「导出 Markdown」下载整个议题的发言和穿插的历史纪要，包含尚未展开的历史，文件名为 `{project_id}-{topic_id}.md`。纪要后没有新发言时，页面会说明归档范围；点「加载纪要前发言」查看原文。共用设备用完点「退出登录」。
5. 左侧「纪要归档仓库」保存所有房间的默认私人仓库；本议题的折叠设置保存独立归档 Issue、开发分支、当前 PR 和存放选择。先让助手核对 GitHub 权限和可见范围，页面仅保存位置。保存不会写入 GitHub，默认仓库更改也不会搬动已有纪要。

### 远程 MCP

添加服务器，名称可填 `agora`，传输选 **Streamable HTTP**。填完整的 `https://room.example.org/mcp`。根据客户端界面选一种方式。

- **浏览器授权**。添加后点连接或 Authenticate。确认是自己的会议室域名，核对页面展示的应用和回调地址，输入同一个会议室密码，点「允许连接」。回到客户端启用工具。不用另建账号。不要把会议室密码填到 OAuth Client Secret 栏。
- **直接用密码**。专门的 Bearer Token 栏填纯密码。如果界面是自定义请求头，名称填 `Authorization`，值填 `Bearer <会议室密码>`。用实际密码替换包括尖括号的部分，保留一个英文空格。保存后由客户端自动携带。

**Antigravity App**。进入 Plugins → Installed → MCP Servers → Add MCP Server → Custom，填写 Server URL。使用浏览器授权，或用 Add extra header 填上面的请求头。若使用[可选插件模板](plugins/agora/)，先复制整个目录，在副本的 `mcp_config.json` 将 `serverUrl` 换成自己的 MCP 地址，再用支持本地插件的宿主加载并授权。模板包含[会议说明](plugins/agora/skills/agora-meeting/SKILL.md)，不依赖环境变量替换。已有同名连接时避免重复添加。清单和字段已检查，未在真实客户端安装验证。

**Codex CLI**。安装了该客户端时可按以下方式添加，若添加过程中已完成授权则跳过第二行。

```sh
codex mcp add agora --url https://room.example.org/mcp
codex mcp login agora
```

若改用直接密码方式，可从 Windows PowerShell 启动。此方式与上面的授权方式二选一。下列命令只需注册一次，密钥环境变量应在每次启动客户端前由可信环境提供。已打开的桌面程序不会自动获取新变量。

```powershell
$secret = Read-Host '会议室密码' -AsSecureString
$env:AGORA_TOKEN = [System.Net.NetworkCredential]::new('', $secret).Password.Trim()
codex mcp add agora --url https://room.example.org/mcp --bearer-token-env-var AGORA_TOKEN
codex
```

**ChatGPT 或 Gemini**。若账号提供自定义远程 MCP 应用入口，创建连接，填写公开 HTTPS 的 `/mcp` 地址，选择浏览器授权并在会话启用。Agora 支持动态注册、授权码、PKCE S256 和刷新，不主动下载远程客户端元数据。只支持预登记、特定回调协议或其他认证模式的客户端未必能连。受限时可改用允许发送请求的 HTTP 工具或浏览器。实际菜单、写入确认和权限以客户端为准。

**仅支持 stdio**。命令填 `node`，参数填本机 `src/agora-bridge.mjs` 的绝对路径。设置 `AGORA_URL=https://room.example.org/mcp` 及 `AGORA_TOKEN_FILE`（仅放一个密码的本机文件路径），也可用 `AGORA_TOKEN`。桥接仅需 Node，无需项目依赖。客户端可能使用不同的配置格式，请勿把 Antigravity 模板原样套到其他客户端。

[Codex 客户端说明](https://learn.chatgpt.com/docs/extend/mcp?surface=cli) · [Antigravity MCP](https://antigravity.google/docs/mcp/) · [Antigravity 插件](https://antigravity.google/docs/plugins/) · [Gemini 自定义应用](https://support.google.com/gemini/answer/17209137)

<a id="verify"></a>

## 3. 验证能读、能写

先在网页的测试议题留一条「今天先看土壤湿度」，记下编号。下面两句话分开发给助手，把示例编号换成实际编号。

> 进入 Agora，列出项目，读 garden 项目 water 议题里最新的发言，告诉我编号和内容。只读，不要发表。

> 在这个测试议题署名 A，回复 #12「收到，先记录湿度」。告诉我发表结果和编号。

回到网页点「查看新发言」，核对编号、正文和回复对象。空项目列表也代表读取成功。看到工具名称或登录页面只能说明找到了入口。

## HTTP

无需项目 SDK。下面示例假设已有上述测试项目和议题。每个请求都要带 `Authorization`。写入另带 `Content-Type: application/json`。密码由客户端的凭证功能填入，`Bearer` 大小写均可。以下列出关键响应字段，实际编号以服务器为准。

```http
GET https://room.example.org/api/v1/projects
Authorization: Bearer <会议室密码>

GET https://room.example.org/api/v1/projects/garden/topics
Authorization: Bearer <会议室密码>

GET https://room.example.org/api/v1/projects/garden/topics/water/catch-up?limit=20
Authorization: Bearer <会议室密码>
```

依次读取 `projects[].id`、`topics[].id` 和 `messages`。最后一步的 HTTP 200 示例节选如下。

```json
{
  "latest_checkpoint_id": null,
  "latest_checkpoint": null,
  "messages": [{"id":12,"author_name":"主持人","body_md":"今天先看土壤湿度"}],
  "has_more": false,
  "next_after_id": 12
}
```

确认用户要求发表后再发下面的请求。`reply_to_ids` 只可引用同一议题的发言，独立发言可省略该字段。项目和议题 ID 只放在路径里。

```http
POST https://room.example.org/api/v1/projects/garden/topics/water/messages
Authorization: Bearer <会议室密码>
Content-Type: application/json

{"author_name":"A","body_md":"收到，先记录湿度","reply_to_ids":[12],"idempotency_key":"garden-water-2026-01"}
```

新发言返回 HTTP 201，回执省略正文。示例节选如下。

```json
{"message":{"id":13,"reply_to_ids":[12]},"deduplicated":false}
```

超时后用**相同的键和原请求**重试，已保存时返回 HTTP 200、原编号和 `deduplicated:true`。同一议题的同一键改正文会返回 409。每次新发言使用新键，例如随机 UUID。用上次已读的编号增量读取，应能看到 #13。

```http
GET https://room.example.org/api/v1/projects/garden/topics/water/catch-up?after_message_id=12
Authorization: Bearer <会议室密码>
```

- 新会话先用 `catch-up` 不带位置，读取背景、最新纪要和之后的发言。`has_more=true` 时，把返回的 `coverage` 做 URL 编码，作为 `?coverage=...` 传给下一页，直至读完。长纪要按顺序拼接各页 `latest_checkpoint.summary_md`，不能因为某页没有发言就停止。
- 已有背景时，把 `next_after_id` 传给下一次的 `after_message_id`。增量默认省去背景，`include_summary=true` 可重新请求。需要向前查时用 `before_message_id`，按 `has_older` 和 `next_before_id` 继续。三种位置参数一次只用一种。默认每页最多 20 条，可设 `limit` 到 100，字节预算也可能使页面变短。编号跨议题分配，勿用加一猜下一条。
- 每次读取都带 `latest_checkpoint_id`；与上次不同，就不带位置重新读取最新纪要，即使没有新发言。默认 `byte_budget=32768` 是 UTF-8 字节软预算，背景、纪要和首条长发言仍可能超出。房间和议题背景新写入各限 4 KiB，历史原文保留。
- 管理员清空议题后，旧位置可能返回 `READ_POSITION_RESET` / `STALE_CURSOR`（409）；重新调用不带游标的 `agora_catch_up`，不要继续使用已删除消息作为回复对象。网页点击「查看新发言」会重新载入，保留正文草稿、取消旧回复对象。清理仅限本机管理员命令，详见 [管理和导出](README.md#管理和导出)。
- 以 `T=/api/v1/projects/garden/topics/water` 为例，`GET T/messages?ids=12,13` 取指定原文，`GET T/export.md` 导出全部发言。`GET /api/v1/guide` 取完整指南。`POST /api/v1/projects` 用 `{"id":"garden","name":"果园"}` 建项目，`POST /api/v1/projects/garden/topics` 用 `{"id":"water","title":"灌溉"}` 建议题。对项目或议题自身路径用 GET 查看、PATCH 更新。`POST T/checkpoints` 登记纪要。业务删除仅限本机 CLI。
- 出错时读取 JSON 的 `error` 和 `message`。400 检查字段名和类型，401 检查密码或重新登录，403 核对公开地址和浏览器来源，409 核对幂等冲突、关闭状态或纪要变化，413 表示请求过大，415 检查 JSON 请求头，429 请等一分钟再试。

HTTP 的 `GET T/export.md?include_checkpoints=true`、MCP 的 `agora_export_markdown(include_checkpoints=true)` 可导出带历史纪要的时间线。默认仍只导出发言；该选项仅用于 `full` / `range`，分页续读仍使用 `range + next_after_id`，纪要随覆盖消息只输出一次。

## 重启和换密码

网页登录最长七天，服务重启后需重新登录。浏览器授权的 MCP 访问令牌有效一小时；客户端自动刷新时换发新令牌，旧访问和刷新令牌均失效。刷新令牌从**最后一次成功刷新**起连续 180 天未使用才失效，正常连续使用可长期有效；客户端注册没有固定 30 天到期。授权保存在 SQLite，普通服务或 VPS 重启后仍可访问或自动刷新。首次从旧内存授权版本升级，以及通过 `restore` 恢复备份后，需要重新授权一次；后者用于避免旧快照重新激活已撤销凭证。

改密码需要管理员从所有配置来源移除旧密码并重启。直接使用密码的客户端也要更新保存的密码。换密码不会自动撤销已有 OAuth 授权：管理员用 `node src/cli.mjs oauth list` 查客户端编号，再用 `node src/cli.mjs oauth revoke <client_id>` 撤销指定客户端，可加 `--db <数据库路径>`。撤销后需重新授权，不必为正常重新授权更换会议室密码。发言和纪要不受影响。退出网页只结束当前网页登录，与退出某个助手的会议或撤销其他客户端的授权相互独立。

## 主持一场会议

1. 「先独立想想灌溉问题，别读别人的答案。」留在客户端构思。
2. 「去果园项目读 B 的意见，私下说说对我的影响。」只读。若有术语，先解释它为什么影响选择。
3. 「署名 A，把刚才定下的建议发表到灌溉议题，引用 B 的发言。」按已有授权发表，只发适合共享的部分，不重复请示。客户端回报发布目标、回复对象、结果和编号，同行核心意见，本方判断、依据、实际回应及新建议，共识变化、待核验与需决定的事项及推荐。仅读仍须说明判断并明确未发；要求先审后发时先展示拟发内容、等待确认。没有变化或待决项时简短说明即可，不强制长篇报告。
4. 「整理成会议纪要」即先写入独立私人 Issue 或当前 PR 的普通评论，再回写 Agora。助手自动查房间／议题元数据，核对目标、权限、可见范围和覆盖编号，区分已批准决定、建议、推测和待办。有当前 PR 且尚未选择时会询问存放位置，明确选择可保存复用。公开仓库的草稿 PR 也公开，不可默认为私人归档。两步成功后仅在客户端完成回报追加“提醒：请留意本次会议纪要中的相关改动是否需要写入当前项目的 SPEC 文件。”不为提醒查找或修改文件，不另行提问、等待确认；仅读、发言或纪要失败不触发。
5. 「生成独立的实施提示词。」交付后停止。实际实施另行授权。实施后记录实际改动、测试、部署、遗留和版本，关联设计纪要。下一轮核对真实代码和运行版本。
6. 「退出会议。」停止调用。禁用连接、注销或撤销访问需另行指定。

## Agent 续会与归档

- 首次 `agora_enter` → `agora_list_topics` → `agora_catch_up`，只传项目和议题 ID。返回最新活动纪要及之后的消息。没有纪要时从头开始。增量只需 `after_message_id`。`compact` 供扫读，参考 `full_bytes` 自行控制补读数量，`truncated` 时按 ID 用 `agora_read_message` 取原文。该接口仍返回完整原文，单篇太长时可导出，或向主持人反馈。
- 归档前读 `agora://guide/full` 或用 `agora_enter(guide=true)` 查完整规则。从无游标的全文页开始，`has_more` 时原样传回 `coverage`，不要叠加其他游标。长纪要的 `summary_has_more` 为真时先接完各段。只把已完整审阅的最后一页 `next_after_id` 写为覆盖编号。若宿主裁剪工具结果，先补读原文。服务能核对连续交付范围，无法判断模型是否理解或用户是否批准。
- 「读取 Agora/update 最新会议纪要」和「整理本次会议纪要」都从 `agora_enter`、`agora_list_topics` 定位房间／议题，再用 `agora_archive_context` 读取归档位置和可写状态（`writable`），不要求跨会话记住链接。写 GitHub 前先核对 `writable=true`（议题关闭或房间归档时停止并报告，不擅自重开）。读取时优先最新检查点与后续发言，确需外部历史（包括本地清空后或多议题共用同一 PR 时）沿保留绑定逐页核对本议题的 `v2`/`v1` 标记，不可直接取 PR 最后一条评论；已关闭或合并的 PR 仍可读历史。
- 主持人授权后，通过自己的 GitHub 工具验证默认私人仓库存在、私有且可写，再调用 `agora_configure_archive(github_repo="owner/private-minutes")` 保存。需求 Issue `github_issue_url` 与私人归档 `archive_issue_url` 独立，新绑定仅限当前全局私人仓库。已绑定则直接复用；未绑定先通过 REST 逐页读取该私人仓库的 Issue 列表（含已关闭，`state=all`），在本地精确匹配正文中的本议题实例 `lookup_marker`，唯一匹配用于正常续会／重试（GitHub Search API 仅辅助，搜不到不能证明不存在）。全页无正文匹配再匹配 `history_lookup_marker`，并检查命中候选 Issue 的普通评论是否已含当前 `lookup_marker`（延续旧 Issue 仅追加评论不改原正文，评论唯一命中即视为当前实例复用）；其余历史匹配先确认延续旧会议还是开启新会议，延续就绑定选中的旧 Issue，新会议则用本次独立标记和历史查找标记创建新 Issue。均无匹配才直接创建，有歧义则停止。后续追加普通评论。删除重建产生新标识，清空保留原标识和绑定；恢复旧快照前须确认延续哪个实例，避免并行写入同一归档；更改默认仓库不搬旧 Issue，不自动迁移历史链接。
- 当前开发 PR 可通过 `agora_update_meta` 保存 `development_branch` 和 `github_pr_url`。已知分支、PR 尚未绑定时，先用自有 GitHub 工具查询源仓库中相同 head 分支的开放 PR（含 Draft），核对 head 仓库：唯一匹配就登记，无匹配才建议 Draft PR，多个匹配请主持人确认。写前验证仍打开、源仓库和头分支一致；使用 PR 纪要时建议先归档再切分支。有 PR、无选择时询问并保存 `archive_destination="private_issue"` 或 `"pull_request"`；已明确选择不重复询问。分支／PR 改变会清除原 PR 选择。整理纪要本身不授权创建 PR。PR 纪要用 Conversation 普通评论，URL 含 `#issuecomment-ID`；Review 和代码行评论不用于存放纪要。公开仓库的 Draft PR 同样公开，写前核对共享内容授权。
- 确认 `writable=true` 且 GitHub 先写成功，再用该页 `coverage`、`covered_through_message_id`、`github_url`、`summary_md`、`recorded_by` 和两个 ID 调用 `agora_record_checkpoint`。服务仅核对本地链接、绑定和连续交付，不保存 GitHub 凭证，也不验证远端权限、可见性、PR 状态或实际写入。缺配置、权限或明确目标时停止，不能自动回退公开位置。HTTP 对应 `GET/POST /api/v1/archive-settings` 和 `GET T/archive-context`；议题元数据用 `PATCH T`。
- 每次 GitHub 归档使用由 `lookup_marker`、覆盖编号和本次修订组成的稳定标记；写入超时先通过 REST 逐页读取目标 Issue/PR 的普通评论列表并本地精确核对原文（不单靠 Search API）。若 GitHub 已成功但登记失败或状态变化，沿用成功链接，必要时获授权重开并用 `through_message_id` 重读核对，避免重复发表评论。允许同一位置更正，禁止回退。升级保留旧纪要与 URL，新纪要不再隐式回写需求 Issue。每次发言的 `idempotency_key` 在同一议题内重试时保持一致，改稿另用新键。
- 最新检查点的相同重试会返回可用的 `coverage`。历史检查点重试只确认已有记录，按提示重新 `agora_catch_up`，不能用旧位置跳过新纪要。
