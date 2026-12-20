# 选择 AList / OpenList 接入方式

BFB 默认通过 WebDAV 上传和管理文件。开发版也支持 [OpenList 原生同步上传](./openlist)。你可以使用 Compose 内置 AList，也可以连接已有 AList 或 OpenList 实例。

| 方式 | 优点 | 需要注意 |
| --- | --- | --- |
| 内置AList | 部署简单，容器内地址固定 | 必须单独持久化并备份`alist/` |
| 已有 AList | 复用现有存储和账号 | 确认 BFB 容器可访问 WebDAV，账号可读写目标目录 |
| 已有OpenList | 可使用 OpenList 的持续维护版本与现有挂载 | 启用 WebDAV 读写权限，先用小视频验证上传和播放 |

BFB不会自动升级外部 AList 或 OpenList，也不会直接管理它们的数据库。页面中的“清理数据”只处理 BFB 的`data`与`temp`，不会删除远端存储服务的数据目录。

继续阅读[使用内置 AList](./built-in)、[接入已有 AList / OpenList](./existing)或[接入 OpenList](./openlist)。
