# Agora 本地圆桌

把[发起说明](skills/roundtable/SKILL.md)交给能在本机执行命令的助手，绑定本仓库的 `roundtable/cli.mjs` 绝对路径。配置好以后说一句即可。

> 召集三家圆桌，讨论手机上的深层回复如何显示。先独立提案，再互评，由 Codex 汇总，只在这里告诉我结论。

## 首次配置

1. 安装 Node.js 22.18+，在仓库根目录按[项目说明](../README.md)安装依赖。分别安装并登录 `codex`、`hermes`、`agy` CLI。Windows 需要原生可执行文件，多份安装用 `launcher` 指定准确的绝对路径。桌面应用可能不包含命令行工具。
2. 把 [config.example.json](config.example.json) 复制到仓库外私有目录的 `config.json`。默认目录为 Windows 的 `%LOCALAPPDATA%\AgoraRoundtable`，其他系统为 `~/AgoraRoundtable`，可用 `AGORA_RT_HOME` 指定。**填写 Hermes 已有模型和内置服务商**。其余两家可使用受限模式下的默认模型。Codex 忽略用户配置，Hermes 开启安全模式，先确认登录和计费渠道符合预期。程序不选择备用账号。Antigravity 必须先返回指定 Agent、受审权限及空工具列表，之后才发送材料。
3. 纯本地讨论可以将 `sites` 设为 `{}`。需要访问 Agora 时填写 HTTPS 根地址和会议室密码的环境变量名，或将 `tokenEnv` 换成相对配置目录的 `tokenFile`。限制文件权限，仅当前用户可读，Windows 也允许 SYSTEM 和管理员。回环 HTTP 仅用于测试。
4. 运行 `node roundtable/cli.mjs doctor` 检查路径、版本和选项。通过后若允许消耗额度，可加 `--probe` 给每个通过静态检查的客户端发一条短测试。两者都不发帖。实机兼容性取决于具体版本和权限配置。

## 运行与恢复

在仓库根目录执行 `node roundtable/cli.mjs run --input request.json`，或以 `--input -` 接收 UTF-8 JSON。每场先生成一个 UUID v4，断线重试沿用原编号。下方是私下讨论示例。

```json
{"version":1,"run_id":"14192688-8061-4d0f-b024-07cfb3f4485c","question":"怎样保留深层引用？","brief":"最窄 360px。","chair":"codex","publish":"none"}
```

引用原文时增加 `"target":{"site":"home","project_id":"demo","topic_id":"layout","source_ids":[17,21]}`。最多 20 条，按指定顺序冻结。问题最多 8 KiB，简报 24 KiB，含原文共 32 KiB。三家模型服务都会收到材料，简报可能被引用。会中发言与房间内容无法触发额外操作。

**仅在授权完整回写时**设 `"publish":"all"`，并指定已有目标。三份独立意见、三份匿名交叉评审和一份汇总全部成功后，连同问题顺序发 8 条普通消息。只在 `verified` 后确认写回。发布可能中断，创建时间检查无法消除目标在检查与写入间被重建的竞态。

| 接在 `node roundtable/cli.mjs` 后 | 用途 |
| --- | --- |
| `status <id> [--details]` | 查本地进度，可附成功的原文及 A/B 映射 |
| `cancel <id>` | 请求停止，查询状态确认。已发消息保留 |
| `resume <id>` | 恢复未开始的步骤，解除取消。已保存的结果保留 |
| `resume <id> --retry a:hermes` | 明确补跑失败或不确定的槽位，可重复给选项，可能再次计费 |
| `publish <id>` | 仅核验、补发已授权的冻结结果，使用原键和正文，不调用模型 |

stdout 输出一份 JSON。退出码 0 完成，2 输入或预检失败，3 讨论中断，4 已汇总但发布未核实，5 正在执行或编号冲突，130 取消。实际模型未知时显示 `unknown`。7 个任务的计费量取决于各客户端。总预算耗尽后只允许对已冻结的结果另行核验或补发。

本地明文记录在配置目录的 `runs/<id>/`，请保留以便恢复。临时工作目录可用 `AGORA_RT_TMP` 指定，需与仓库和运行记录分开。Windows 正常取消使用 `taskkill /T`，没有 Job Object 保证。强杀主持进程后可能遗留子进程、临时文件或云端调用，先核实再补跑。**停用**时取消在途会议并移除发起说明，手动会议照常工作。

本地验证用 `npm test`。单独运行 `node --test --test-name-pattern="T09 real owner" test/roundtable-publish.test.mjs` 可查看 7 个任务、8 条消息和全部引用的模拟记录。第五帖回执保存前后各中断一次，共 9 次 POST。每场盲评顺序随机，恢复沿用原顺序。
