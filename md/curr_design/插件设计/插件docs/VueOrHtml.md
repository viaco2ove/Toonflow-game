# 同时支持 Vue 和 HTML
同时支持 Vue 和 HTML 格式的插件的前端部分的开发。

## HTML +js 
适合简单插件开发。但是js 格式不可控。错误发生率极高。老掉牙的技术

# vue
适合复杂插件开发。 Vue 框架 自带脚本验证能力。
而且有较好的组件拆分能力。
vue/src/App.vue   ←  你在改这里
        ↓
    yarn vite build
        ↓
ui/game.html    ←  iframe 加载，其他形式的嵌入，事件响应等

> **2026-12-31 补注**
> - 产物细节：`vite build` 输出 `../ui/index.html`，`npm run build` 里再 `renameSync` 成 `ui/game.html`
>   （宿主 `getAsset` 取的是 `ui/game.html`）；手动 `npx vite build` 后记得改名。
> - `ui/game.html` 是**单文件内联产物**（convoy v0.7.42 已 5.2MB）——别再往里塞 base64 大图，大图走资产外置。
> - ★ **共享纯逻辑要放 `vue/src/<模块>/` 且不碰 DOM**：`entry.ts` 会 import 它（前后端同一份算法），
>   因此 **esbuild 必须 `--bundle`**；改共享模块要**两条链路都重建**（vite build + esbuild + cp 安装副本）。
> - 本地调试：dev-host 桩（`npm run dev -- --conn`，3000 端口，不接后端）/ test-host（node，5000）/ 真宿主（5175 + 60002）。
>   详见插件仓 [`vite build.md`](../../../../../toonflow-game-plugins/md/curr_design/plugins_docs/插件补充/vite%20build.md)。