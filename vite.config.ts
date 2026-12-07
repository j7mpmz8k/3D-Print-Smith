import { defineConfig, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';

// @lofcz/openscad-wasm/openscad.js contains a fallback `new URL(\`./\${path}\`, import.meta.url).href`
// in locateFile that triggers Vite's asset-import-meta-url glob over the entire package directory,
// emitting a duplicate 8.16 MB openscad.fonts copy plus raw unbundled assets. Since `.wasm` already
// takes the static WASM_URL branch, stripping that dynamic fallback keeps the single code-split chunk.
function stripOpenScadDynamicAssetGlob(): Plugin {
  const dynamicLocateUrl = 'new URL(`./${path}`, import.meta.url).href';
  return {
    name: 'strip-openscad-dynamic-asset-glob',
    enforce: 'pre',
    transform(code, id) {
      if (!id.includes('@lofcz/openscad-wasm/openscad.js')) {
        return null;
      }
      if (!code.includes(dynamicLocateUrl)) {
        return null;
      }
      return {
        code: code.replace(dynamicLocateUrl, 'path'),
        map: null,
      };
    },
  };
}

export default defineConfig({
  plugins: [react(), stripOpenScadDynamicAssetGlob()],
  root: 'client',
  build: {
    outDir: '../dist',
    emptyOutDir: true,
  },
  server: {
    port: 5173,
    proxy: {
      '/api': 'http://localhost:3000',
    },
  },
  worker: {
    format: 'es',
    plugins: () => [stripOpenScadDynamicAssetGlob()],
  },
  optimizeDeps: {
    include: ['occt-import-js'],
    exclude: ['@lofcz/openscad-wasm'],
  },
});
