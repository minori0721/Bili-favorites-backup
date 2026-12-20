import { createRequire } from "node:module";
import { defineConfig } from "vitepress";

const require = createRequire(import.meta.url);
const rootPackage = require("../../package.json") as { version: string };
const repository = "https://github.com/minori0721/Bili-favorites-backup";
const siteBase = "/Bili-favorites-backup/";

export default defineConfig({
  lang: "zh-CN",
  title: "Bili-favorites-backup",
  titleTemplate: ":title | BFB 文档",
  description: "把B站收藏夹持续归档到OpenList或AList云盘，并确认远端文件真的存在。",
  base: siteBase,
  cleanUrls: true,
  lastUpdated: true,
  sitemap: {
    hostname: "https://minori0721.github.io/Bili-favorites-backup/",
  },
  head: [
    ["link", { rel: "icon", href: `${siteBase}favicon.ico`, sizes: "any" }],
    ["link", { rel: "icon", type: "image/svg+xml", href: `${siteBase}favicon.svg` }],
    ["meta", { name: "theme-color", content: "#3451b2" }],
    ["meta", { property: "og:type", content: "website" }],
    ["meta", { property: "og:title", content: "Bili-favorites-backup 文档" }],
    ["meta", { property: "og:description", content: "面向OpenList或AList云盘的B站收藏夹持续备份系统" }],
  ],
  vite: {
    plugins: [
      {
        name: "bfb-local-favicon",
        configureServer(server) {
          server.middlewares.use((req, res, next) => {
            if (req.url !== "/favicon.ico") return next();
            res.statusCode = 302;
            res.setHeader("Location", `${siteBase}favicon.ico`);
            res.end();
          });
        },
      },
    ],
  },
  markdown: {
    lineNumbers: true,
  },
  themeConfig: {
    logo: "/logo.svg",
    siteTitle: "BFB",
    nav: [
      { text: "首页", link: "/" },
      { text: "快速开始", link: "/guide/introduction" },
      { text: "连接 OpenList / AList", link: "/alist/overview" },
      { text: "功能演示", link: "/features/workflow" },
      { text: "日常维护", link: "/operations/update" },
      { text: "问题排查", link: "/troubleshooting/docker-hub" },
      { text: `v${rootPackage.version}`, link: "/reference/releases" },
    ],
    sidebar: {
      "/": [
        {
          text: "01 快速开始",
          items: [
            { text: "项目定位", link: "/guide/introduction" },
            { text: "5分钟 Docker 部署", link: "/guide/docker" },
            { text: "首次登录", link: "/guide/first-login" },
            { text: "添加 B 站账号", link: "/guide/add-account" },
            { text: "完成首次同步", link: "/guide/first-sync" },
          ],
        },
        {
          text: "02 连接 OpenList / AList",
          items: [
            { text: "选择接入方式", link: "/alist/overview" },
            { text: "使用内置 OpenList", link: "/alist/built-in" },
            { text: "接入已有存储", link: "/alist/existing" },
            { text: "OpenList 上传与权限", link: "/alist/openlist" },
            { text: "添加网盘与 WebDAV 路径", link: "/alist/storage" },
            { text: "升级与备份存储服务", link: "/alist/upgrade" },
          ],
        },
        {
          text: "03 功能演示",
          items: [
            { text: "整体运行流程", link: "/features/workflow" },
            { text: "本地归档库", link: "/features/archive-library" },
            { text: "UP 投稿订阅", link: "/guide/up-subscriptions" },
            { text: "在线内容与封面", link: "/features/online-content" },
            { text: "归档播放器", link: "/features/player" },
            { text: "四列任务队列", link: "/features/queue" },
            { text: "下载与上传限速", link: "/guide/transfer-limits" },
            { text: "上传确认", link: "/features/upload-verification" },
            { text: "异常熔断与恢复", link: "/features/recovery" },
            { text: "充电视频", link: "/features/charging" },
            { text: "分P历史归档", link: "/features/history" },
            { text: "共享画质重调", link: "/features/quality-upgrade" },
          ],
        },
        {
          text: "04 日常维护",
          items: [
            { text: "更新镜像", link: "/operations/update" },
            { text: "日志", link: "/operations/logs" },
            { text: "缓存与残片", link: "/operations/cache" },
            { text: "迁移、备份与回滚", link: "/operations/migration" },
            { text: "安全配置", link: "/operations/security" },
          ],
        },
        {
          text: "05 问题排查",
          items: [
            { text: "Docker Hub 拉取超时", link: "/troubleshooting/docker-hub" },
            { text: "B站风控与账号失效", link: "/troubleshooting/bilibili" },
            { text: "WebDAV 405", link: "/troubleshooting/alist-405" },
            { text: "远端延迟可见", link: "/troubleshooting/visibility-delay" },
            { text: "缓存已满", link: "/troubleshooting/cache-limit" },
            { text: "容器重启恢复", link: "/troubleshooting/restart" },
          ],
        },
        {
          text: "06 参考",
          items: [
            { text: "配置项", link: "/reference/configuration" },
            { text: "状态含义", link: "/reference/statuses" },
            { text: "用户视角架构", link: "/reference/architecture" },
            { text: "兼容性边界", link: "/reference/compatibility" },
            { text: "版本与升级记录", link: "/reference/releases" },
          ],
        },
      ],
    },
    socialLinks: [{ icon: "github", link: repository }],
    search: {
      provider: "local",
      options: {
        translations: {
          button: { buttonText: "搜索文档", buttonAriaLabel: "搜索文档" },
          modal: {
            noResultsText: "没有找到相关内容",
            resetButtonTitle: "清除查询",
            footer: {
              selectText: "选择",
              navigateText: "切换",
              closeText: "关闭",
            },
          },
        },
      },
    },
    outline: { level: [2, 3], label: "本页内容" },
    docFooter: { prev: "上一页", next: "下一页" },
    lastUpdated: { text: "最后更新于", formatOptions: { dateStyle: "medium", timeStyle: "short" } },
    editLink: {
      pattern: `${repository}/edit/main/docs/:path`,
      text: "在 GitHub 上编辑此页",
    },
    notFound: {
      title: "页面不存在",
      quote: "这个地址没有对应的文档，可能是页面已经移动。",
      linkLabel: "返回文档首页",
      linkText: "返回首页",
    },
    footer: {
      message: `<a href="${repository}/blob/main/LICENSE">GPLv3</a> · <a href="${repository}/blob/main/THIRD_PARTY_NOTICES.md">第三方声明</a> · <a href="${siteBase}licenses.txt">文档站组件与字体许可</a>`,
      copyright: "Bili-favorites-backup",
    },
  },
});
