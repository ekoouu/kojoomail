# 测试

| 文件 | 用途 |
|---|---|
| `../src-tauri` 里 `cargo test --lib` | 单元测试：HTML 转文本、文件夹名解码、注入过滤、邮件解析、JSON 容错、一键登录流程（假登录服务器）、代理隧道 |
| `e2e/flow.js` | 端到端：启动真实程序 → 添加账号 → 读信 → AI → 发信给自己 → 归档撤销 → 右键 → 待办 → 深色 → 内存 → 删账号 |
| `e2e/mem.ps1` | 统计程序和 WebView2 子进程的内存（按 `--webview-exe-name=kojoomail.exe` 认进程；必须纯 ASCII，PowerShell 5 按 ANSI 读） |
| `e2e/ai-services.js` | 多家模型服务：两个本机假服务器 + 隐藏启动的测试实例（不弹窗口、不需要邮箱、不联网），核对「第一家不行自动换下一家、密钥各用各的、停用 / 排序 / 换主机清密钥」：`node ai-services.js <调试版 kojoomail.exe>` |
| `e2e/ai-retry.js` | 分析失败的邮件在服务恢复后自己补上：一个本机假服务器 + 往测试实例的库里直接放假邮件（不需要邮箱、不联网、不弹窗口；含一次重启，约两分半）：`node ai-retry.js <调试版 kojoomail.exe>` |
| `e2e/portable-lock.js` | 便携版和「打开时验证密码」：数据都落在程序旁边的 data 里、不自己装更新；设密码、锁上后后台拒掉读数据的请求、关窗口自动锁、重启后锁着、连着输错要等、放 reset-lock 去掉锁（只在 Windows 上跑；不需要邮箱、不联网、不弹窗口，约一分钟）：`node portable-lock.js <调试版 kojoomail.exe>` |
| `e2e/lock-draft.js` | 开着「打开时验证密码」时写到一半把窗口关到托盘：关的那一刻起读邮件就被拒、随后锁上、解锁后写到一半的邮件原样打开、草稿箱里只有一份（不需要邮箱、不联网、不弹窗口）：`node lock-draft.js <调试版 kojoomail.exe>` |
| `e2e/compose-fix.js` | 写信发信的几处：收件人补全不顶掉刚打的地址、回复自己发出的信、发送中的草稿不能再打开、删账号前数清本机独有的草稿和待办、转发时原附件带不上会提示（不需要邮箱、不联网、不弹窗口，约一分钟）：`node compose-fix.js <调试版 kojoomail.exe>` |
| `e2e/sync-real.js` + `seed_sync.py` | 收信同步拿真邮箱跑（用临时测试号；不弹窗口，含一次重启，约两分钟）：正文只预取最新 40 封、没同步过的文件夹做服务器搜索后不缺信、标已读 / 移动照常、库里留着没办完的移动时程序还能打开。先 `py tests/seed_sync.py <IMAP 服务器> <邮箱> <密码>`，再 `node sync-real.js <调试版 kojoomail.exe> <服务器> <邮箱> <密码>` |
| `e2e/idle.sh` | 空闲内存/CPU：`KJM_KEEP=1` 跑完 flow.js 保留数据目录，再 `bash idle.sh <exe> <数据目录>` 分前台和托盘两种量 |

端到端流程：
1. 准备一个能用密码登录 IMAP/SMTP 的测试邮箱（`flow.js` 默认在欢迎页选「kojoo.co」，换别的服务商改脚本里那一行），最好先往收件箱放几封样例邮件
2. 编调试版：`node node_modules/@tauri-apps/cli/tauri.js build --debug --no-bundle`
3. `cd tests/e2e && npm ci && KJM_AI_KEY=<可选> node flow.js <调试版 kojoomail.exe> <截图输出目录> <测试邮箱> <密码>`

测试实例用临时数据目录（`KOJOOMAIL_DATA`）和单独的凭据命名空间，不碰本机正式数据。
