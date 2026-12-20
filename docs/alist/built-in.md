# 使用内置 OpenList

[一键部署](../guide/docker)使用 `openlistteam/openlist:v4.2.10`。BFB 和 OpenList 各自登录，密码分别由 `ADMIN_PASS` 和 `OPENLIST_ADMIN_PASSWORD` 设置。

## 首次连接

1. 在 `http://服务器地址:5244` 用 `admin` 和 `OPENLIST_ADMIN_PASSWORD` 登录 OpenList，添加网盘。为 BFB 创建专用账号，授予目标目录的 WebDAV 读取、管理、创建目录和上传权限。
2. 在 BFB 全局设置中填写内部通信地址 `http://openlist:5244`、专用账号和密码。旧版如预填 `http://alist:5244`，请手动改为新地址。
3. 按该账号能看到的目录填写目标路径。保存后执行只读检查，再上传一个小视频确认写入和播放正常。

默认使用 WebDAV。开发版还支持 [OpenList 原生同步上传](./openlist)。

## 数据与升级

`openlist-init` 只为数据卷根目录设置属主，成功退出后由普通用户运行 OpenList。配置和挂载保存在 `openlist_data` 卷，更新时保留原 Compose 项目名和数据卷，不要执行 `docker compose down -v`。详见[升级与备份](./upgrade)。

已有 AList 的用户请保留原 Compose 和 `./alist`，只更新 `app` 服务。新模板不会迁移旧挂载，请勿把 AList 数据目录直接挂给 OpenList。
