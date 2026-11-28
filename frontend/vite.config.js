import { defineConfig } from 'vite';

export default defineConfig({
  server: {
    proxy: {
      '/quote': {
        target: 'https://agent-judge-v2.mr-aliramezani2.workers.dev',
        changeOrigin: true,
        rewrite: (path) => path,
      },
    },
  },
});
