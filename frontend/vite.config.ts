import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';

interface ProxyResponseLike {
  headers: Record<string, string | string[] | undefined>;
  on?: (event: string, listener: () => void) => void;
}

interface ServerResponseLike {
  writableEnded: boolean;
  write: (chunk: string) => void;
  end?: () => void;
}

export default defineConfig({
  plugins: [react(), tailwindcss()],
  server: {
    proxy: {
      '/v1': {
        target: 'http://localhost:8080',
        changeOrigin: true,
        configure: (proxy) => {
          const emitter = proxy as unknown as {
            on: (
              event: 'proxyRes',
              listener: (
                proxyRes: ProxyResponseLike,
                req: unknown,
                res: ServerResponseLike,
              ) => void,
            ) => void;
          };
          emitter.on('proxyRes', (proxyRes, _req, res) => {
            const contentType = proxyRes.headers['content-type'];
            if (typeof contentType === 'string' && contentType.includes('text/event-stream')) {
              // Flush headers + initial SSE comment so EventSource.onopen fires immediately.
              globalThis.setTimeout(() => {
                if (!res.writableEnded) {
                  res.write(': connected\n\n');
                }
              }, 0);
              // Propagate upstream SSE socket close/abort so EventSource reconnects and triggers polling fallback.
              proxyRes.on?.('close', () => {
                if (!res.writableEnded) {
                  res.end?.();
                }
              });
            }
          });
        },
      },
      '/healthz': {
        target: 'http://localhost:8080',
        changeOrigin: true,
      },
      '/docs': {
        target: 'http://localhost:8080',
        changeOrigin: true,
      },
      '/openapi.json': {
        target: 'http://localhost:8080',
        changeOrigin: true,
      },
      '/metrics': {
        target: 'http://localhost:8080',
        changeOrigin: true,
      },
    },
  },
});
