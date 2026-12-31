# 资产集与VFS挂载

> 扩展根：`server/lib/packs.cjs`、`serve.cjs`、`vfs.js`、`webapp/src/stores/pack.js`、`webapp/src/composables/usePackPick.js`。
> **注意**：项目自述 `AGENTS.md` 写「元数据优先读登记目录 `assets/assetpacks/<dir>`，再回落 `map_design`」，与代码相反——代码是 **map_design 优先**（`packs.cjs:99-116` 有明确注释说明原因）。以代码为准。

## 一、三层概念

| 层 | 位置 | 角色 | 铁律 |
|---|---|---|---|
| **兜底层** | `ikemen-fs/file/` + `ikemen-fs/manifest.json` | 随站点/APK 分发的默认资源（5 个兜底角色、9 个 stage、`data/`、`external/script/*.lua`、`font/`、`sound/`、`save/`） | **只读**；资产集的角色**永远不拷进来** |
| **资产集** | `workshops/toon-fighting-web/map_design/<故事目录>/`（工作区）或用户自选文件夹 | 一个故事的全量资产（`chars/ data/ external/ font/ stages/`）+ 元数据 JSON | 保持自己的相对布局，靠 VFS **零拷贝挂载** |
| **登记簿** | `assets/assetpacks/index.json` + `assets/assetpacks/<packId>/` | 只放**元数据 JSON 快照**（pack/story/roster/mapping），`dirName` 指向真实磁盘目录 | 不放引擎资产、不上传后端 |

`packBase(dir)` 定位顺序（`packs.cjs:234`）：`map_design/<登记簿 dirName>` → `map_design/<dirName>` → `map_design/<dir>` → `assets/assetpacks/<dir>`，取第一个存在的目录。
`packMeta(dir)` 逐文件按同序「先找到的那个」取值（所以改 `map_design` 的 `roster.json` 立即生效，登记目录那份是快照）。

## 二、资产集里的 JSON

| 文件 | 作用 | 关键字段（实测自「末世选择」包） |
|---|---|---|
| `pack.json` | 资产集身份 | `id`（只允许 `[A-Za-z0-9_.-]`）、`name`、`version`、`type`（`full-asset` / `mapping`）、`stories[]`（用于「资产集跟随故事」）、`createdAt`、`manifestStamp`、`notes` |
| `story.json` | 会话绑定种子 | `storyName`、`sessionId`（PC）、`sessionId_local`、`sessionId_android`、`worldId` |
| `roster.json` | 故事角色 ↔ 实体默认绑定 | `chars[]`：`{name, roleType, isPlayer, desc, profession, defCharacterAssets, avatarPath?}` |
| `mapping.json` | 角色池 + 文案 + 技能 | `charPool[]`（声明池）、`charPoolNotes{}`、`rosterProfessions[]`、`versus{intro,win,lose,roundStart,roundEnd}`（对战/练习旁白池）、`moves`（技能条最高优先级） |
| `survival.json` | 生存模式 | `name`、`desc`、`rounds`、`ai{start,step,max}`、`pool[]`、`defaultNarration{intro,win,lose,…}`、`stages{"N":{chars,intro,win,lose,…}}`、`bosses{mini,mid,final:{stage,char|chars,title,ai,intro,win,lose}}` |
| `chars/<id>/char.json` | 角色资产标记 | `charId`、`displayName`、`roleType`、`profession`、`keyframeMode`（`none/some/merge/all`）、`variantOf`、`description`、**`genericSkills[]`**（泛技能：`{name, desc, cmd, fx, cd, rarity, atk{kind,rangeM,dmgPct,hits,healPct,atkUp,durSec,speed,pierce}}`） |
| `manifest.json` | 资产集自己的打包清单 | `{stamp, files:{相对路径: 字节数}}`——**挂载清单优先取它**，没有才现扫目录 |

`packFiles(dir)` 会把 `manifest.json / pack.json / story.json / roster.json / mapping.json` 从挂载清单里**剔除**（元数据不是引擎资产，挂上去会让引擎误以为有同名 `.def`）；`baseUrl` = `./` + 相对仓库根路径。

## 三、角色池与「能不能跑」

- `packCharIds(dir)`：`<base>/chars/` 下的目录名。
- `packCharDefName(dir, id)`：入口 def = **与目录同名**的 `.def`，找不到才取排序第一个（一个包里常有 `LaoLeiKFM.def` / `RalfAct.def` / `ikari.def` 多个）。
- `packCharUsable(dir, id)`：入口 def 的 `[Files]`（`cns/st/st1..st8/stcommon/…`）引用资产能解析——**资产集根 + 兜底层 `data/` 一起解析**（引擎本来就会去兜底层找 `common1.cns.zss`）。
- `packCharPool(dir)` = `mapping.charPool ∩ 可用角色`；声明池里没有可用的但目录里有能跑的 → **用目录里的**（声明可能过期，目录才是实物）。这是「这个资产集能跑哪些角色」的唯一真源。
- `packSelectDef(dir)`：现生成 `data/select.def`——`[Characters]` 只列**可用**角色（`id/defName`），`[ExtraStages]` 列 `stages/*.def`；运行时以挂载方式盖住兜底那份。
- `readCharMeta(charId, packDir)` 查找顺序：`map_design/<packDir>/chars/<id>` → `assets/assetpacks/<packDir>/chars/<id>` → `map_design/<登记簿 dirName>/chars/<id>` → 兜底 `ikemen-fs/file/chars/<id>`。

## 四、登记流程（用户自选文件夹）

1. 主界面点「选择资产集文件夹」→ `<input type="file" webkitdirectory>`。
2. `readPackFiles(fileList)`：**只读根层级**的 `pack.json`（必需，缺了报「这个文件夹不是资产集」）、`story.json`、`roster.json`、`mapping.json`；非根层文件一律忽略。
3. `POST /api/packs/register {dirName, pack, story, roster, mapping}` → `registerPack()`：
   - `id = safePackId(pack.id) || safePackId(dirName)`（防路径穿越）；
   - 只写 4 个 JSON 到 `assets/assetpacks/<id>/`（缺失的可选文件不写）；
   - 登记簿同 id **幂等覆盖**（原子写：tmp + rename）。
4. 前端 `pack.load()` 重扫 → `usePack(dir)` 切包 → `bindPackToSession(dir, manual=true)` 写 `tf_fight_bind`；**没选会话时挂 `pendingBind`，选完会话自动补写**。

## 五、VFS（`vfs.js`）

| API | 作用 |
|---|---|
| `ikemenVfsInit(manifestUrl, preloadList, onProgress)` | 预载清单（`external/script/main.lua`、`save/config.json`），返回文件数；**内部装载 mod overlay**（所以 `ikemenMods.add` 必须在它之前调） |
| `ikemenVfsMount(id, baseUrl, files)` | 把资产集挂进 VFS（零拷贝、零磁盘占用）；挂载的**路径 + 大小 + 来源 URL 折进 Build ID**（联机两人挂不同资产集不会算成同一个 build） |
| `ikemenMods.add(vpath, bytes)` | 写覆盖层（如 `save/user-config.ini`） |
| `ikemenVfsRegisterFiles` / `fetchFile` | 引擎按 vpath 懒加载 |

**读取顺序**：`contents`（浏览器覆盖层 / localStorage `ikemen-vfs11:*`）→ `mounts`（资产集）→ `manifest`（兜底层）。
因此：**改了服务器上的资源但行为像旧版 → 先清 localStorage 或换全新 user-data-dir**。

## 六、铁律

1. **兜底层 manifest 必须同步**：动了 `ikemen-fs/file/` 任何文件（尤其 `.lua`）就要重建 `ikemen-fs/manifest.json`（遍历 `file/`、排除 `*.bak*`、key 用相对 `file/` 的 `/` 路径、值取字节数，写 `{stamp, files}`），否则引擎**静默加载旧内容**。脚本：`.cache/scripts/rebuild-manifest.mjs`。
2. **资产集有自己的 manifest.json**：改资产集里的文件（例如给 `Krauser.cmd` 加 `triggerall = 0`）必须**同步它的 `files` 表 + bump `stamp`**，手机端还要 `push-pack` 重推（手机资产集是独立数据）。
3. **资产永不进兜底层**：一万个资产集各拷一份进引擎目录既撑爆体积又把第三方包混进分发物。
4. **`-p<n>` 传完整相对路径**（`chars/<id>/<def>`，来自 `/api/packs/:dir/files` 的 `defs`），不传裸 id。
5. **元数据 JSON 不进挂载清单**（`packFiles` 已剔除）。
6. **「缺角色」= 资产集自己缺**（`mapping.charPool` 减资产集自带可用角色），不是「引擎目录里没有」。

## 七、现状注意点

- 登记簿 `index.json` 里 `heita-v1` / `tiantian-v1` 有条目，但 `assets/assetpacks/` 下**没有对应目录** → `listPacks()` 会跳过它们（要求登记目录里有 `pack.json`），实际由 `map_design` 的同名故事目录提供（`source:"map_design"`）。
- `pack.json.manifestStamp`（如 `local38`）与资产集 `manifest.json.stamp`（如 `local87`）可以不一致，仅作记录，不参与校验。
- `mapping.charPool` 会列一些**不在资产集里**的 id（如 `LinYu`、`LinYuKF`、`LinYuKFA`、兜底角色），只有「声明 ∩ 可用」才进池。
