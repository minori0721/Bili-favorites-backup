# 日志

BFB提供队列看板、精简输出、原始输出和调试模式。常规网页日志写入`data/logs.json`；解析失败时的BBDown Debug日志位于`data/debug/*.log`。

网页日志最多保留 500 条。开发版仍实时显示下载进度，历史记录按视频每 10 秒采样一次，相同的零速进度只保留一条。警告和错误不参与采样，日志满时优先移除进度记录。

普通写入按 300 毫秒窗口合并，在后台写入临时文件后原子替换。退出时保存最后一批日志并等待旧写入清理。突然断电仍可能丢失最后一个写入窗口内的日志，归档任务和恢复证据的持久化规则不受影响。

实时日志连接接收缓慢时会自动重连，并重新展示当前保留的最近500条日志。需要更早记录时查看已有容器日志或 Debug 日志；重连期间后台备份继续运行。

## Debug日志轮转

默认同时遵守三项上限，任一超出就从最旧完整`.log`开始删除：

- 保留14天。
- 最多200个文件。
- 总计最多256 MiB。

可用环境变量覆盖：

```dotenv
BFB_DEBUG_LOG_RETENTION_DAYS=14
BFB_DEBUG_LOG_MAX_FILES=200
BFB_DEBUG_LOG_MAX_MIB=256
```

非法值会回退默认值并输出安全警告。轮转只处理`data/debug`直属完整`.log`，不跟随符号链接，也不删除未知文件。

## 分享日志前

统一脱敏器会清除Authorization、Cookie、Set-Cookie、token、CSRF和URL凭据，但日志仍可能包含BVID、文件名、目录和接口类别。公开前应人工检查，不要上传整个`data`目录或迁移包。

## 容器日志

```bash
docker compose logs --since=30m app
docker compose logs --tail=200 openlist
```

先区分错误来自B站、BBDown/aria2、BFB调度器还是 OpenList / AList WebDAV，再决定处理方向。
