import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import basicSsl from "@vitejs/plugin-basic-ssl";

// 기본은 HTTPS(iPad Safari에서 마이크 접근에 secure context 필요).
// 로컬 디버그용은 `npm run dev:http` (localhost는 http여도 secure context).
export default defineConfig({
  plugins: [react(), ...(process.env.LUDENS_HTTP ? [] : [basicSsl()])],
  server: {
    host: true,
    proxy: {
      "/api": {
        target: "http://localhost:8787",
        changeOrigin: true,
      },
    },
  },
});
