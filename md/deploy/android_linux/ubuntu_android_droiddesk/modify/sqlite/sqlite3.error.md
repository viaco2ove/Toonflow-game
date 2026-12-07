# 问题
[env] file /opt/toonflow/toonflow-game-app/env/.env.local
Database path: /data/toonflow/db.sqlite
Knex: run
$ npm install sqlite3 --save
Could not locate the bindings file. Tried:

# 因果链
找到 “一开始” 的部署记录了，真相清楚了 ——**文档里压根没有解决过 sqlite3 绑定问题，而且埋雷的就是 `nodejs.md` 里这行**：

```
npm install -g n
n 22        # ← 用 n 把 Node 升到 22（ABI 127）
```

**完整因果链**：

1. 项目最初在旧 Node 版本下 `npm install`，sqlite3 装上了当时的二进制（比如 node-v115）
2. 后来按 nodejs.md 执行 `n 22` 原地升级 Node → **ABI 从旧版变成 v127，旧绑定作废**
3. 部署文档配置了 npmmirror 镜像，但只覆盖了 electron、sass 两个二进制包 ——**sqlite3 的预编译包走的是 GitHub Releases**，容器网络拉不到，回退本地编译又缺工具链，于是只剩 JS 壳
4. 只要服务不重启就一直 “装作正常”，这次重启（删日志后）第一次真正走到模块加载，报错浮现

也就是说：不是我删出来的，是 `n 22` 升级时就注定要炸，只是炸的时机撞上了清理。

**修复命令**（对应文档的镜像思路补上 sqlite3 的镜像，手机连上我就跑）：

```
cd /opt/toonflow/toonflow-game-app
export sqlite3_binary_site="https://npmmirror.com/mirrors/sqlite3/"
npm rebuild sqlite3 --update-binary
```

npmmirror 官方有 sqlite3 预编译镜像（`/mirrors/sqlite3/`），arm64 + v127 的包都有，不需要编译工具链。装完 `pm2 restart toonflow-game` 验证。

顺手把这条也补进 `android-clear-ubuntu-trash` 技能吗？——"`n 22` 升级 ABI 后 sqlite3 等原生包必须 rebuild，npmmirror 有 sqlite3_binary_site 镜像”。


# 里要分清**三个东西
不是的，这里要分清**三个东西**——升级 Node 只弄坏了其中一个：

| 东西 | 是什么 | 现在的状态 |
| --- | --- | --- |
| **`db.sqlite` 数据库文件** | 你的数据本身（角色、存档等），SQLite 文件格式 | ✅ **完好无损**，而且 SQLite 文件格式向前兼容——新版本引擎读旧文件完全没问题，不存在“旧数据库不能用” |
| **`sqlite3` npm 包的 JS 部分** | 纯 JS 代码，调 Knex、传 SQL | ✅ 完好 |
| **`node_sqlite3.node` 原生绑定** | 一个编译好的 C++ 二进制，负责让 JS 连接数据库引擎 | ❌ **坏的就是它**——旧的是给旧 Node ABI 编的，Node 升到 22 后这文件跟新运行时不匹配，等于“翻译官失联” |

打个比方：`db.sqlite` 是保险柜里的账本（没动过），`node_sqlite3.node` 是打开账本要用的那把**匹配锁芯的钥匙**——你换了锁芯（升级 Node），旧钥匙（旧 ABI 编译的二进制）插不进去了，而新钥匙（linux-arm64 + v127 的编译版）从来没配过。

所以：

- 数据 100% 安全，不需要迁移、不需要升级数据库
- 只要补一个匹配 Node 22 + linux-arm64 的新绑定（npm rebuild 拉镜像包），程序起来后直接读原来的 `db.sqlite`，什么数据都不会丢

# **仓库声明式解决**
加`.npmrc` + postinstall

项目的 `.npmrc`（与 package.json 同级，无后缀）里加一行：

```
sqlite3_binary_site=https://npmmirror.com/mirrors/sqlite3/
```

这样任何机器（手机容器、新服务器）上 `npm install` / `npm rebuild` 时都会**自动**从 npmmirror 拉 arm64/v127 的二进制，不再碰 GitHub。这跟你们文档里已验证过的 electron/sass 镜像是同一套机制，只是补上了 sqlite3 这一项。

再保险一层，package.json 加个 postinstall 脚本：

```
"scripts": {
  "postinstall": "npm rebuild sqlite3 --update-binary"
}
```

每次装依赖后自动重配绑定，与当前 Node ABI 始终匹配 —— 以后再 `n 22` 升级 Node，装包时自动重编译对应 ABI，不会再留雷。