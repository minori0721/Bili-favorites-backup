# 升级与备份 OpenList / AList

内置 OpenList 使用固定版本。升级前停止写入，备份项目的 `openlist_data` 卷和 BFB 的 `data/`、`temp/`。

```bash
docker compose stop app openlist
docker volume ls
```

确认备份可恢复后，同时修改 `openlist-init` 和 `openlist` 的镜像版本，执行 `docker compose pull openlist-init openlist` 和 `docker compose up -d openlist`。验证存储服务后再执行 `docker compose up -d app`。

已有 AList 的用户请保留原 Compose 和 `./alist`，只更新 `app` 服务。新模板不会迁移旧挂载，请勿把 AList 数据目录直接挂给 OpenList。

## 升级后验收

至少验证：

- 登录 OpenList / AList 后台。
- 列出BFB目标目录。
- 上传一个测试文件并读取准确大小。
- 使用画质替换或重命名时，验证 MOVE 或 COPY+DELETE；使用路径迁移时，验证 COPY。
- 下载并比对文件。
- 删除测试文件。

确认以上动作后再启动 BFB 批量任务。外接 OpenList / AList 的升级完全由你管理，BFB 不会改动其镜像或数据。

具体网盘驱动所需的方法和权限见[兼容范围](../reference/compatibility#openlist-alist-webdav)。
