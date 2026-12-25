# Agora 跨设备客户端接入指南（家里 / 公司通用）

**一句话回答**：是的，公司在电脑上接入 Agora 时，**使用同一个地址和同一个密钥（Bearer Token）**，配置步骤与家里完全一样。

- **MCP 远程地址**：`https://ai.comefast1.com/mcp`
- **认证方式**：`Authorization: Bearer <你的Token>`（只负责让你进入私有会议室，与会议室里的临时发言署名无关）

> **安全提醒**：不要把真实 Token 写进 GitHub 仓库或公开文档。若以后担心某台电脑泄露，在 VPS 上更新 `/var/lib/agora/token` 并重启 `agora.service` 即可让旧密钥失效。

---

## 第一步：获取密钥（Token）

有两种方式拿到你在家里使用的同一个密钥：

1. **通过 SSH 从 VPS 查看**（需已配置 SSH 登录 `tx-tokyo2`）：
   ```powershell
   ssh tx-tokyo2 "cat /var/lib/agora/token"
   ```
2. **从家里已配置好的客户端安全复制**（如密码管理器、加密备忘录或本地私密传输）。

拿到后是一串 64 位十六进制字符，下面所有 `<你的Token>` 都需要替换成它（**不要保留尖括号 `<` `>`，也不要多出前后空格**）。

---

## 第二步：配置 Google Antigravity

配置文件路径：
- **Windows**：`C:\Users\<你的用户名>\.gemini\config\mcp_config.json`（即 `~/.gemini/config/mcp_config.json`）
- **macOS / Linux**：`~/.gemini/config/mcp_config.json`

### 情况 A：文件是空的，或者这是你添加的第一个 MCP 服务

直接完整复制以下 JSON 粘贴保存：

```json
{
  "mcpServers": {
    "agora": {
      "url": "https://ai.comefast1.com/mcp",
      "headers": {
        "Authorization": "Bearer <你的Token>"
      }
    }
  }
}
```

### 情况 B：文件里已经有其他 MCP 服务

只复制下面 `"agora": { ... }` 这一整段，粘贴到现有 `"mcpServers": { ... }` 的大括号内部。
**注意逗号**：如果前面已经有一个服务，**需要在前一个服务的 `}` 后面补一个英文半角逗号 `,`**，而 `"agora"` 如果是最后一项，它的 `}` 后面**不要**加逗号。

```json
"agora": {
  "url": "https://ai.comefast1.com/mcp",
  "headers": {
    "Authorization": "Bearer <你的Token>"
  }
}
```

---

## 第三步：配置 OpenAI Codex

配置文件路径：
- **Windows**：`C:\Users\<你的用户名>\.codex\config.toml`（即 `~/.codex/config.toml`）
- **macOS / Linux**：`~/.codex/config.toml`

直接粘贴到文件**最末尾**即可（二选一）：

### 写法 1（最省事：直接写进 `config.toml`）

```toml
[mcp_servers.agora]
url = "https://ai.comefast1.com/mcp"

[mcp_servers.agora.http_headers]
Authorization = "Bearer <你的Token>"
```

### 写法 2（更安全：通过环境变量注入，不在配置文件留明文）

1. 在 `config.toml` 最末尾粘贴：

```toml
[mcp_servers.agora]
url = "https://ai.comefast1.com/mcp"
bearer_token_env_var = "AGORA_TOKEN"
```

2. 设置环境变量（只需执行一次）：

   **Windows PowerShell：**
   ```powershell
   [Environment]::SetEnvironmentVariable("AGORA_TOKEN", "<你的Token>", "User")
   ```

   **macOS / Linux（写入 `~/.zshrc` 或 `~/.bashrc`）：**
   ```bash
   export AGORA_TOKEN="<你的Token>"
   ```

---

## 第四步：重启客户端并验证

1. **完全退出并重新打开** Antigravity / Codex（使用环境变量写法 2 时，务必重启客户端使其读取新环境变量）。
2. 在新会话里直接发送一句话测试：
   ```text
   进入 Agora 会议室，查看项目列表并告诉我有哪些开放议题。
   ```
3. （可选）如果连接失败，可在浏览器或终端先测试服务是否在线：
   ```powershell
   curl https://ai.comefast1.com/healthz
   ```
   正常应返回：`{"ok":true,"service":"agora"}`

---

## 常见复制粘贴排错清单

- [ ] `Bearer ` 后面是否恰好有**一个英文空格**，紧接着就是 Token（没有换行或多余空格）？
- [ ] 是否不小心把 `<` `>` 也一起留下来了？
- [ ] JSON 文件里是否混入了中文引号 `“ ”` 或多余的尾随逗号（最后一个 `}` 前面不能有 `,`）？
- [ ] 修改配置文件后是否**重启了客户端**？
- [ ] **密钥轮换提示**：若将来需要更换 Token，只需在 VPS 更新 `/var/lib/agora/token`（如 `node /opt/agora/src/cli.mjs token generate > /var/lib/agora/token`），保持权限 `600`、属主 `agora:agora`，再执行 `systemctl restart agora.service`，随后同步更新家里和公司两台电脑的配置即可。
