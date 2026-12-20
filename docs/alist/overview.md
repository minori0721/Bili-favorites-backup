# 选择 OpenList / AList 接入方式

BFB 默认通过 WebDAV 上传和管理文件。开发版也支持 [OpenList 原生同步上传](./openlist)。新安装推荐使用内置 OpenList，已有存储服务可直接接入。

| 方式 | 优点 | 需要注意 |
| --- | --- | --- |
| 内置 OpenList | 一键部署，内部地址固定 | 备份 `openlist_data` 数据卷 |
| 已有 OpenList | 复用账号和挂载 | 开启 WebDAV 读写权限 |
| 已有 AList | 兼容原有部署 | 保留原地址和数据目录 |

BFB不会自动升级外部 OpenList 或 AList，也不会直接管理它们的数据库。页面中的“清理数据”只处理 BFB 的`data`与`temp`，不会删除远端存储服务的数据目录。

继续阅读[使用内置 OpenList](./built-in)、[接入已有 OpenList / AList](./existing)或[接入 OpenList](./openlist)。
