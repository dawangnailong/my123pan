# 123pan 前端上传/下载入口笔记

来源：
- 官网首页 `https://www.123pan.com/` 与其前端 bundle（`umi.3c0fdbe0.js` 及按路由拆分的 `*.async.js`）
- 云盘主站 `https://yun.123pan.cn/` 的前端 bundle（`app.3a6a3162308dd4f94876.1798204891.js`、`vendors-async-25020acd...chunk.js` 等）
- 用 Firefox DevTools MCP（`@mozilla/firefox-mcp@0.11.2`，headless Firefox 153 + geckodriver 0.37.1）打开 `https://yun.123pan.cn/` 时捕获的网络请求

> 说明：以下字段名来自官方前端源码和未登录状态下的网络抓包；上传/下载接口需要登录态，本仓库没有真实账号，因此带 ⚠ 的响应处理是按前端代码推断的，需要登录后验证。

## 1. 域名与鉴权

| 用途 | 地址 |
|---|---|
| 登录页 | `https://user.123pan.cn/centerlogin?redirect_url=...` |
| 云盘前端 | `https://yun.123pan.cn/` |
| 前端请求的 API base（生产环境） | `https://api.123278.com/b/api/` |
| 开发/金丝雀等环境 | 见 bundle 里 `api.123pan.cn` / `api.123278.com` / `*canary*` 列表，不要在扩展里默认使用 |
| 静态资源 | `https://statics.123pan.com/123pan-resources/prod/...` |

鉴权信息（官方前端 `yun.123pan.cn`）：
- `localStorage.authorToken`：以 `Authorization: Bearer <authorToken>` 发送。
- `localStorage.LoginUuid`：作为 `LoginUuid` 请求头发送。
- 通用请求头：

```http
platform: web
App-Version: 3
LoginUuid: <localStorage.LoginUuid>
Authorization: Bearer <localStorage.authorToken>
Content-Type: application/json;charset=UTF-8
```

- 请求同时带站点 cookie（`credentials: "include"`）。
- 实测（Firefox MCP 临时安装扩展、页面写入假 authorToken）：`GET file/list/new` 能到达 `https://api.123278.com/b/api/file/list/new` 并返回 `{ "code": 401, "message": "未登录" }`；说明 base、`platform` / `App-Version` / `Authorization` 头与错误链路已被服务端识别（成功路径仍需真实登录）。
- MCP 临时安装扩展（Firefox 153.8）后，扩展 background 若长时间无内容页心跳，MV3 事件页会被挂起；本项目用 `content.js` 15 秒心跳 + `alarms` 1 分钟兜底保持 bridge 长轮询。
- 未登录访问 `https://yun.123pan.cn/` 会 302 到 `https://user.123pan.cn/centerlogin?...`；登录页会用阿里云滑块/设备风控（`cloudauth-device-dualstack...`、`1gkapk.captcha-open.aliyuncs.com`）。
- 前端发出的 GET 请求有时还会附加一个随机 query 参数（例如 `?3704719973=1798255878-...`），看起来是防缓存/追踪用的，不是鉴权本身。POST 请求的 body 见下。

## 2. 上传流程（已从 `vendors-async-25020acd` 的 UploadClient 还原）

上传走一套 OSS 预签名分片流程，接口都在同一个 `API_BASE` 下：

1. **创建上传任务**
   `POST upload/v1/oss/file/create`

   ```json
   {
     "etag": "<文件 MD5 十六进制>",
     "filename": "cover.png",
     "parentFileID": 0,
     "size": 123456,
     "type": 1
   }
   ```

   响应 `{ code: 0, data: ... }`：
   - 若 `data.reuse === true`：秒传，`data.Info` 里是文件信息。
   - 否则需要 `data.preuploadID` 和 `data.sliceSize`（单位字节）。

2. **逐片取预签名 URL 并 PUT 分片**
   `POST upload/v1/oss/file/get_upload_url`

   ```json
   { "preuploadID": "...", "sliceNo": 1 }
   ```

   响应 `data.presignedURL`。对 `presignedURL` 直接：

   ```http
   PUT <presignedURL>
   Content-Length: <分片长度>

   <分片原始字节>
   ```

   分片序号从 1 开始，每片大小为 `sliceSize`。浏览器端用 XHR `PUT`，响应头里的 `ETag` 被前端记录，但前端最后的 `upload_complete` 只发送 `preuploadID`。

   ⚠ 预签名 URL 的域名不一定是主 API 域；扩展需要 `<all_urls>` 或动态权限才能跨域 PUT。

3. **完成上传**
   `POST upload/v1/oss/file/upload_complete`

   ```json
   { "preuploadID": "..." }
   ```

   - 如果 `data.async` 为真或 `data` 中没有文件信息，则轮询：

4. **轮询异步合并结果**
   `POST upload/v1/oss/file/upload_async_result`

   ```json
   { "preuploadID": "..." }
   ```

   直到 `data.completed === true`。

辅助接口：
- `POST upload/v1/oss/file/list_upload_parts` `{ "preuploadID": "..." }` → 断点续传时列已上传分片。
- `POST upload/v1/oss/file/mkdir` → 创建文件夹（个人空间）。
- 旧版文件夹创建仍走 `file/upload_request`，例如创建文件夹体：
  `{ "driveId": 0, "etag": "", "fileName": "...", "parentFileId": 0, "size": 0, "type": 1, "duplicate": 1, "NotReuse": true, "event": "...", "operateType": 16, ... }`

## 3. 文件列表

`GET file/list/new`（查询参数，官方前端通过 axios GET 发送），常用参数：

```text
driveId=0
parentFileId=0
limit=100
next=0
Page=1
orderBy=update_time
orderDirection=desc
trashed=false
SearchData=
OnlyLookAbnormalFile=0
event=homeListFile
operateType=1
inDirectSpace=false
fileCategory=0
isSearchOrder=false
fileTypes[]=0
```

响应 `{ code: 0, data: { InfoList: [...], Next: ... } }`（字段大小写按前端兼容代码为 `InfoList` / `Info` / `info`）。本仓库的扩展调用后原样返回 JSON。

## 4. 下载流程

1. **文件元数据**（如果命令行没传）：
   `POST file/info`

   ```json
   { "fileIdList": [123456] }
   ```

   前端兼容读取 `data.infoList[0]` / `data.InfoList[0]` / `data.Info` 等字段，取 `FileId`、`Etag`、`S3KeyFlag`、`Type`、`FileName`、`Size`。

2. **取得下载地址**（新版）：
   `POST v2/file/download_info`

   ```json
   {
     "driveId": 0,
     "etag": "<Etag>",
     "fileId": 123456,
     "s3keyFlag": "<S3KeyFlag>",
     "type": 0,
     "fileName": "cover.png",
     "size": 123456
   }
   ```

   响应 `{ code: 0, data: { DownloadUrl: "..." } }`。旧接口 `file/download_info` 字段相同。

   前端对 `DownloadUrl` 可能返回的 JSON 还会再取 `redirect_url`；扩展已做最多 4 层 JSON 跳转跟随。

3. 下载得到的文件流按原始字节保存（不修改内容）。

其他相关接口（仅从 bundle 中看到，未实现）：
- `v2/file/batch_download_info`：批量下载。
- `file/download/traffic/check`、`share/download/traffic/check`：下载流量检查。
- `restful/goapi/v1/file/selfDownload/info`、`shareDownload/info`：分享/自下载信息。
- `v2/file/upload_complete`? 未发现；上传完成走 OSS 路径。

## 5. 与官方网页行为的差异（务必知悉）

- 扩展只复用官方前端已登录页面的 `authorToken` 与 `LoginUuid`，不破解登录、验证码或签名。
- 扩展对请求做了最小实现，不包含官方前端的埋点、风控参数、随机 query 参数和部分重试逻辑；服务端若校验这些参数，接口可能返回业务错误，错误会原样通过 bridge 返回给 CLI。
- 测试时请先打开 `https://yun.123pan.cn/` 确认已登录，再在扩展弹窗点击“检查登录态”，并先用自家小文件测试 `list`、`upload`、`download`。
