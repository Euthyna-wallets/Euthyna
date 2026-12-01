import { defineConfig } from "vite";

// One small page: no inline script or style, so the CSP in public/_headers can forbid them.
export default defineConfig({
  build: { target: "es2022", assetsInlineLimit: 0, modulePreload: { polyfill: false }, sourcemap: false },
});
