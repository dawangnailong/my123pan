# my123pan

把 123 云盘免费个人空间当作**可丢弃的加密冗余节点**的小工具集：

- **CLI（`src/`）**：加密 + PNG 隐写打包/解包、本地 bridge、命令入口。
- **Firefox 扩展（`extension/`）**：在已登录的 `yun.123pan.cn` 页面读取 `authorToken`，调用官方前端同款上传/下载接口，作为 CLI 与 123pan 之间的桥接。
- **Firefox DevTools MCP 配置（`.mcp.json` + `scripts/run-firefox-mcp.sh`）**：开发/检查 123pan 前端时使用 `@mozilla/firefox-mcp`（WebDriver BiDi）。

> 这是一个个人测试/研究项目。混淆只能降低被简单检测命中的概率，不能保证不被识别；详见 [docs/anti-detection.md](docs/anti-detection.md) 和 123 云盘用户协议第 3.7 / 3.7.10 / 3.4.2(4) 条。

## 快速开始

要求：Node.js ≥ 20（当前环境 Node 24）、Firefox（用于加载扩展）。

```bash
# 1) 运行内置自测（加密、PNG-LSB 打包、错误口令/损坏拒绝、bridge 上传下载模拟）
npm test

# 2) 把一个文件打包成加密混淆 PNG
export MY123PAN_PASS='your strong passphrase'
node src/cli.mjs pack ./secret.bin -o ./out/cover.png
# 可选：使用真实照片作载体（容量需 >= 载荷）
node src/cli.mjs pack ./secret.bin -o ./out/cover.png --cover ./photo.png

# 3) 从 PNG 恢复
node src/cli.mjs unpack ./out/cover.png -o ./restored/secret.bin
```

`pack` 输出会显示容量、使用率、输出大小与膨胀倍数。默认生成 1920×1080 的渐变壁画作 fallback 载体；真实使用建议 `--cover` 传自己的 PNG（8-bit RGB/RGBA）。

## 扩展与 bridge 工作流

```
终端 A：node src/cli.mjs bridge
   │ 输出 URL（默认 http://127.0.0.1:8787）与随机 token（保存在 ~/.config/my123pan/bridge.json，0600）
   ▼
Firefox：加载 extension/ 临时扩展 → 打开并登录 https://yun.123pan.cn/
   → 点击扩展图标 → 粘贴 URL/token → 保存并重连 → “检查登录态”
   ▼
终端 B：node src/cli.mjs list [--all] [--recursive] [--search 关键词]
        node src/cli.mjs mkdir 目录名 [--parent 0]
        node src/cli.mjs upload out/cover.png --name cover.png [--parent 0] [--duplicate 1|2]
        node src/cli.mjs download <fileId> -o restored/cover.png
        node src/cli.mjs unpack restored/cover.png -o restored/secret.bin
        node src/cli.mjs rename <fileId> 新名
        node src/cli.mjs move <fileId...> --to <parentFileId>
        node src/cli.mjs info <fileId...>
        node src/cli.mjs trash <fileId...> / restore <fileId...> / delete <fileId...>
        node src/cli.mjs api GET file/list/new --query 'limit=5'
```

临时加载扩展（Firefox 153 ESR）：`about:debugging#/runtime/this-firefox` → “临时载入附加组件” → 选择 `extension/manifest.json`。也可以使用 web-ext：

```bash
npx web-ext run --source-dir extension --firefox /usr/bin/firefox
```

扩展弹窗只保存 bridge URL/token；`authorToken` / `LoginUuid` 每次从当前打开的 123pan 标签页读取，不落盘。

### Firefox DevTools MCP

项目根目录的 `.mcp.json` 配置了 `firefox` 服务器（`@mozilla/firefox-mcp@0.11.2`，无头、developer 工具集）。`scripts/run-firefox-mcp.sh` 会自动寻找 PATH 或 `/tmp` 下的 `geckodriver`（本机 Firefox 153 需要外部 geckodriver；Firefox MCP 自带的下载器在当前离线环境可能失败）。启动后需要重启 Claude Code 会话加载 MCP 工具。

本次开发期间已用同一个 MCP server 的 stdio JSON-RPC 接口启动 headless Firefox 153 抓取了 `https://yun.123pan.cn/` 的登录跳转与 API 域名（见 [docs/123pan-api-notes.md](docs/123pan-api-notes.md)）。安装 geckodriver（若系统没有）：

```bash
# 本环境已有 /tmp/geckodriver；其他环境可从 Mozilla 官方 release 下载
# https://github.com/mozilla/geckodriver/releases
```

> 注意：Firefox MCP 的 `list_extensions` 工具要求 Firefox ≥ 158，本机 153.8 会报错；但 `install_extension`（`type: "path"`）经实测可以在 153.8 上临时安装扩展目录。扩展的 `background.scripts` 在 Firefox MV3 下是事件页，空闲约 30 秒会被挂起：`content.js` 在打开的 123pan 页面里每 15 秒发一次 `MY123PAN_HEARTBEAT`，`background.js` 另用 `alarms`（1 分钟）兜底唤醒，避免长轮询循环被挂起。

## 目录结构

```
.
├── package.json
├── .mcp.json
├── scripts/run-firefox-mcp.sh
├── src/
│   ├── cli.mjs          # 命令行入口：pack/unpack/selftest/bridge/upload/download/list/mkdir/rename/move/trash/restore/delete/info/api/status
│   ├── crypto.mjs       # AES-256-GCM + scrypt，格式 M123PAN1
│   ├── png.mjs          # 纯 Node PNG 编解码 + 渐变封面生成
│   ├── carrier.mjs      # PNG RGB LSB 隐写帧（MPS1 头 + SHA-256 截断校验）
│   ├── pack.mjs         # pack/unpack 组合
│   ├── bridge.mjs       # 127.0.0.1 HTTP 长轮询桥 + blob 流
│   └── config.mjs       # ~/.config/my123pan/bridge.json
├── extension/
│   ├── manifest.json    # Firefox MV3
│   ├── background.js    # 长轮询 bridge；调用 123pan OSS 上传 / 下载 API
│   ├── content.js       # 读取页面 authorToken / LoginUuid
│   ├── popup.html/css/js
├── docs/
│   ├── 123pan-api-notes.md
│   └── anti-detection.md
├── test/
│   ├── run.mjs                  # pack/bridge 集成测试
│   └── background-integration.mjs # 扩展 background 对接 mock 123pan API
```

## 参数与容量

| 参数 | 默认 | 说明 |
|---|---|---|
| `--cover` | 无（生成渐变图） | 真实 PNG 载体，8-bit RGB(2) 或 RGBA(6)，非隔行 |
| `--width/--height` | 1920×1080 | 生成封面的尺寸 |
| `--bits` | 1 | 每 RGB 通道使用的 LSB 位数，1..4；2 翻倍容量但更易被分析 |
| `--seed` | 固定 | 生成封面用的随机种子 |
| `--no-compress` | 关 | 默认先 deflate 再加密（仅在压缩更小时采用） |
| `--scrypt-n` | 32768 | scrypt N；自测用 16384 加速 |
| `--pass/--pass-file` / `MY123PAN_PASS` | — | 口令来源，至少一个 |

容量（仅 RGB 三通道，帧开销 20 字节）：

- 1920×1080 bits=1 ≈ 777 KB；bits=2 ≈ 1.56 MB
- 3840×2160 bits=1 ≈ 3.11 MB

外层 PNG 的字节熵接近 8（zlib 后的数据本来如此），文件是合法 PNG。体积随载荷占比变化很大：小载荷主要被封面整张图主导（1920×1080 的 64 KiB 载荷约 1.0 MiB；1280×720 装 256 KiB 约 808 KiB、约 3.1×；3840×2160 装 1 MiB 约 4.8 MiB），详见 `docs/anti-detection.md`。

## Bridge 协议摘要

- `GET /v1/next?token=...&wait=25`：扩展长轮询取命令（`upload` / `download` / `list` / `mkdir` / `rename` / `move` / `trash` / `restore` / `delete` / `info` / `api` / `ping`）。
- `POST /v1/result?token=...`：扩展回传 `{id, ok, result|error}`。
- `GET /v1/blob/:id?token=...`：上传时扩展从 bridge 拉原始文件流。
- `POST /v1/blob/:id?token=...`：下载时扩展把原始字节写回 bridge（bridge 写入 CLI 指定的 `savePath`）。
- `POST /api/command`（`X-Bridge-Token`）：CLI 入队命令并等待结果。
- `GET /api/status`：查看扩展是否已连接。

所有监听都绑定 `127.0.0.1`；token 不会出现在仓库里。

## 已验证（真实免费账号端到端实测）

- 离线单测：`npm test`（加密/隐写往返、错误口令/损坏拒绝、bridge、mock 123pan API 的 background 上传分片/列表/管理命令/下载/弹窗消息）。
- 真实账号（2026-12，Firefox 162 + 临时扩展 + 本地 bridge）：
  - 请求签名 `dykey`（CRC32 时间串 + `o|n|path|web|3|h`）已在 `extension/background.js` 实现，`file/list/new`、`file/info` 等正常返回 `code=0`；
  - `pack` → `upload`（新协议 `file/upload_request → s3_upload_object/auth 或 s3_repare_upload_parts_batch → PUT → upload_complete/v2 → upload_complete/result`）实测成功：1.49 MiB PNG 单分片、18,000,000 字节文件 2 分片；重名冲突自动 `duplicate:1` 改名 `name(1).png`，`--duplicate 2` 覆盖成功；
  - `list` 单页 / `--all` / `--recursive` / `--search` / `--trashed`、`mkdir`、`rename`、`move`、`trash`、`info` 均实测成功；
  - 免费账号无回收站权益：`trash` 后文件直接永久清理（`list --trashed` 为空，`info` 返回空 `infoList`）；
  - `download` 走到 `v2/file/download_info` 时免费账号因“自用下载流量不足”返回 `code=5113`，属账号配额限制；下载代码路径沿用第一轮已验证的 `dispatchList[0].prefix + downloadPath` 解析。

## 已知限制

1. **需要登录**：扩展依赖已登录页面里的 `authorToken`；未登录时命令会返回明确的错误。
2. **下载受账号流量配额限制**：免费账号下载流量用尽时 `v2/file/download_info` 返回 `code=5113`；上传/列表/管理操作不受影响。
3. **回收站/彻底删除**：免费账号删除即永久清理；`restore`/`delete` 命令在有回收站权益的账号上才有效（接口形态已按前端源码实现）。
4. **扩展权限较宽**：`host_permissions: ["<all_urls>"]` 是为了兼容预签名上传/下载的任意 CDN 域名；仅建议本机临时加载使用。
5. **抗检测强度有限**：见 `docs/anti-detection.md`；不要把它当成“不可识别加密”的保证。
6. **明文可压缩性**：已压缩/随机明文不会被 deflate 缩小，PNG 体积膨胀更明显。
