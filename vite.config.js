/**
 * Vite 构建配置，针对 Tauri 开发做了专门调整。
 *
 * 关键点：
 *  - 固定端口 1420 + strictPort：Tauri 启动时会等待这个确切端口，端口被占用就报错而非换端口；
 *  - TAURI_DEV_HOST 存在时把 HMR 切到独立 ws 端口（1421），用于真机/远程调试场景；
 *  - clearScreen:false 让 Rust 编译错误不被 Vite 刷屏清掉，方便同时排查前后端问题；
 *  - 忽略监听 src-tauri：避免 Rust 文件变动触发前端无意义的整页重载。
 *  - AutoImport/Components + ElementPlusResolver：让 ElMessage 等 API 和组件按需自动引入。
 */
import { defineConfig } from "vite";
import vue from "@vitejs/plugin-vue";

import AutoImport from 'unplugin-auto-import/vite'
import Components from 'unplugin-vue-components/vite'
import { ElementPlusResolver } from 'unplugin-vue-components/resolvers'

import process from "node:process";
const host = process.env.TAURI_DEV_HOST;

// https://vite.dev/config/
export default defineConfig(() => ({
  plugins: [
  vue(),
   AutoImport({
      resolvers: [ElementPlusResolver()],
    }),
    Components({
      resolvers: [ElementPlusResolver()],
    }),
  ],

  // Vite options tailored for Tauri development and only applied in `tauri dev` or `tauri build`
  //
  // 1. prevent Vite from obscuring rust errors
  clearScreen: false,
  // 2. tauri expects a fixed port, fail if that port is not available
  server: {
    port: 1420,
    strictPort: true,
    host: host || "127.0.0.1",
    hmr: host
      ? {
          protocol: "ws",
          host,
          port: 1421,
        }
      : undefined,
    watch: {
      // 3. tell Vite to ignore watching `src-tauri`
      ignored: ["**/src-tauri/**"],
    },
  },
}));
