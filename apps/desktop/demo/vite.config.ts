// The bubble as a web page with made-up data: `vite build --config demo/vite.config.ts`.
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

export default defineConfig({ root: __dirname, base: "./", plugins: [react()], build: { outDir: "dist", assetsInlineLimit: 0, rollupOptions: { output: { entryFileNames: "[name].js", chunkFileNames: "[name].js", assetFileNames: "[name][extname]" } } } });
