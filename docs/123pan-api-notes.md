# 123pan 前端 API 笔记（2026-12 实测版）

来源：`https://yun.123pan.cn/` 生产前端 bundle（`app.3a6a3162308dd4f94876.1798204891.js`、`vendors-initial...js`、`runtime.js` 及懒加载 chunk），以及在已登录免费账号上通过扩展逐条实测。

## 1. 域名与鉴权

| 用途 | 地址 |
|---|---|
| 云盘前端 | `https://yun.123pan.cn/` |
| API base（生产） | `https://api.123278.com/b/api/` |
| 静态资源 | `https://statics.123pan.com/123pan-resources/prod/...` |

鉴权取自页面 `localStorage`：
- `authorToken` → `Authorization: Bearer <authorToken>`
- `LoginUuid` → `LoginUuid` 请求头

通用请求头：

```http
platform: web
App-Version: 3
LoginUuid: <localStorage.LoginUuid>
Authorization: Bearer <localStorage.authorToken>
Content-Type: application/json;charset=UTF-8   (POST)
```

请求带站点 cookie（`credentials: "include"`）。

## 2. 请求签名 `dykey`（必须）

前端 axios 拦截器给**每个**请求附加首个 query 参数 `<h>=<o>-<n>-<sig>`，缺失时服务端返回 `{"code":-1,"message":"非法请求"}`。

```
o   = round((Date.now() + 60*tzOffsetMin*1000 + 288e5) / 1000)      // 北京时间秒级时间戳
n   = round(1e7 * Math.random())
ts  = o * 1000
d   = new Date(ts + 60e3*new Date(ts).getTimezoneOffset() + 36e5*8)
f   = yyyy + MM + dd + HH + mm                                      // 12 位数字串（UTC+8 时间）
p   = f 的每一位数字经 "a,d,e,f,g,h,l,m,y,i,j,n,o,p,k,q,r,s,t,u,b,c,v,w,s,z" 映射为字母
h   = crc32(p)                                                       // 十进制字符串
sig = crc32(`${o}|${n}|${pathname}|${platform}|${appVersion}|${h}`) // pathname 含 /b/api/ 前缀
```

例：`?4215348037=1798334810-7546301-1466060657`。GET 带 params 时前端把签名放进 params；POST / 无 params 的 GET 追加到 URL。本扩展统一把签名作为 URL 第一个 query 参数。

## 3. 文件列表 `GET file/list/new`

参数（`parentFileId`、`trashed`、`SearchData`、分页游标 `next`/`Page` 均实测可用）：

```
driveId=0 & limit=100 & next=0 & Page=1
orderBy=update_time & orderDirection=desc
parentFileId=<id> & trashed=false
SearchData=<关键词或空>
event=homeListFile            // 回收站列表用 event=recycleListFile & trashed=true
operateType=1 & inDirectSpace=false & fileCategory=0 & isSearchOrder=false
OnlyLookAbnormalFile=0 & fileTypes[]=0
```

响应 `data`：`InfoList[]`（`FileId/FileName/Type(1=目录)/Size/Etag/S3KeyFlag/ParentFileId/Trashed/UpdateAt/AbsPath/...`）、`Next`（游标字符串，`"-1"` 表示结束）、`Len`、`IsFirst`、`Total`。搜索时响应额外含 `searchTotal` 等字段。

## 4. 文件信息 `POST file/info`

```json
{ "fileIdList": [ { "fileId": 43417440 } ] }
```

对象数组（旧的数字数组会得到 `infoList: []`），响应 `data.infoList[]`。

## 5. 上传（新协议，实测通过）

前端上传器模块（`vendors-initial` module 66856）流程：

1. 计算文件 MD5 → `etag`。
2. `POST file/upload_request`

   ```json
   { "driveId": 0, "etag": "<md5>", "fileName": "x.png", "parentFileId": 0,
     "size": 12345, "type": 0, "RequestSource": null, "duplicate": 1 }
   ```

   - `duplicate`：冲突时 `1` 保留两份（服务端自动改名 `name(1).png`）、`2` 覆盖；不传时冲突返回 `code=5060`。
   - 响应 `data`：`Key`、`Bucket`、`FileId`、`UploadId`、`StorageNode`、`SliceSize`、`UploadFileStatus`、`Reuse`、`Info`。
   - `Reuse=true` 且 `Info` 存在 → 秒传/已存在，直接拿 `Info.FileId`（冲突保留两份/覆盖重试后也走这条路）。
   - `UploadFileStatus === 255` → 服务端已在合并，跳过上传直接轮询结果。
3. 分片：
   - 文件 `size <= SliceSize` 为单分片，否则多分片（实测 16 MiB 一片，18,000,000 字节文件切 2 片）。
   - 多分片可先 `POST file/s3_list_upload_parts` `{bucket,key,uploadId,StorageNode}` 断点续传（`data.Parts[]`，分片完成条件 `Size == SliceSize || (最后一片 && Size != 0)`）。
   - `POST file/s3_upload_object/auth`（单分片）或 `POST file/s3_repare_upload_parts_batch`（多分片）：

     ```json
     { "bucket": "...", "key": "...", "partNumberStart": 1, "partNumberEnd": 3,
       "uploadId": "...", "StorageNode": "..." }
     ```

     响应 `data.presignedUrls`（键为分片号字符串，1 起始）与 `data.headers`。
   - 对每个分片 `PUT presignedUrls[n]`（带上 `headers`），从响应头取 `ETag`。
4. `POST file/upload_complete/v2`（实测成功）：

   ```json
   { "fileId": 700, "bucket": "...", "fileSize": 12345, "key": "...",
     "isMultipart": true, "uploadId": "...", "StorageNode": "..." }
   ```

   响应 `data.file_info` 存在即最终结果；否则轮询 `GET file/upload_complete/result`（query 同 body，间隔 `data.duration ?? 2`s，上限 900s）直至 `data.file_info`。
5. 建目录：同一 `file/upload_request`，`{driveId:0, etag:"", size:0, type:1, duplicate:1, RequestSource:null, fileName, parentFileId}`，响应 `data.Info.FileId`。

旧版 `upload/v1/oss/file/*` 接口已不再对应现网前端。

## 6. 下载 `POST v2/file/download_info`

```json
{ "driveId": 0, "etag": "...", "fileId": 43417440, "s3keyFlag": "...",
  "type": 0, "fileName": "...", "size": 1526178070 }
```

响应 `data`：`dispatchList[0].prefix + downloadPath` 组成下载 URL（也兼容 `DownloadUrl`）。旧接口 `file/download_info` 作为 fallback。免费账号下载流量用尽时返回 `code=5113 抱歉！自用下载流量不足...`。

## 7. 文件操作（均已实测）

| 操作 | 接口 | body |
|---|---|---|
| 重命名 | `POST file/rename` | `{driveId:0, fileId, fileName, duplicate:1, RequestSource:null}` |
| 移动 | `POST file/mod_pid` | `{RequestSource:null, event:"fileMove", fileIdList:[{FileId}], operatePlace:1, parentFileId}` |
| 移入回收站 | `POST file/trash` | `{RequestSource:null, driveId:0, event:"intoRecycle", fileTrashInfoList:[{FileId}], operatePlace:1, operation:true}` |
| 从回收站还原 | `POST file/trash` | `{driveId:0, fileTrashInfoList:[{FileId}], operation:false, event:"recycleRestore", operatePlace:1, RequestSource:null, safeBox:false}` |
| 彻底删除 | `POST file/delete` | `{fileIdList:[{fileId}], event:"recycleDelete", operatePlace:1, RequestSource:null, vCode?}` |
| 还原到指定目录 | `POST file/recover/by_path` | `{parentFileId, fileIds:[id]}` |
| 清空回收站 | `POST file/trash_delete_all` | `{event:"recycleClear", RequestSource:null, vCode?}` |

注意：免费账号（无回收站权益）执行 `file/trash` 后文件会被直接永久清理，`list --trashed` 为空且 `file/info` 返回空列表。

## 8. 前端页面细节

- 请求拦截器统一注入 `dykey` 签名；响应拦截器处理业务错误码（如 5113 下载流量、401 未登录、5060 重名冲突）。
- 文件操作 UI（context menu、移动、重命名、批量重命名、删除确认）在 `app*.js` 及 `src_file_actions_*` 懒加载 chunk 中，调用形态见上表。
