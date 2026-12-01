import { defineConfig } from "vite";
import { fileURLToPath } from "node:url";

export default defineConfig({
  resolve: {
    // 播放器沿用独立项目的 @/ 风格导入；主程序仍使用相对路径，互不影响
    alias: {
      "@": fileURLToPath(new URL("./src/player", import.meta.url)),
    },
  },
  clearScreen: false,
  server: {
    port: 1420,
    strictPort: true,
  },
  build: {
    target: "es2022",
    sourcemap: false,
    // 每次构建清空 dist：Tauri 会把整个目录打进安装包，
    // 保留旧 hash 文件会让产物从 8 MB 一路涨到几十 MB
    emptyOutDir: true,
    rollupOptions: {
      // 桌面歌词是独立窗口页面，需要单独作为入口打包
      input: {
        main: "index.html",
        "desktop-lyrics": "src/pages/desktop-lyrics.html",
        "audio-player": "src/pages/audio-player.html",
      },
    },
  },
});
