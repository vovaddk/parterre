import node from '@astrojs/node';
import { defineConfig, envField, memoryCache } from 'astro/config';

const secret = (options = {}) => envField.string({ context: 'server', access: 'secret', ...options });

export default defineConfig({
  output: 'server',
  server: { port: Number(process.env.PORT) || 4321 },
  // Nothing in this application takes a large body: orders are ids, scans come a hundred at a time.
  adapter: node({ mode: 'standalone', bodySizeLimit: 256 * 1024 }),
  session: {
    // Staff only. Buyers have no session: an order is opened with its own secret link.
    driver: { entrypoint: new URL('./src/server/session-driver.ts', import.meta.url) },
    cookie: { name: 'parterre-staff', sameSite: 'lax', secure: true },
    ttl: 12 * 60 * 60,
  },
  cache: { provider: memoryCache() },
  security: {
    // src/middleware.ts makes this check for every request, and against SITE_URL. See same-origin.ts.
    checkOrigin: false,
    csp: {
      scriptDirective: { resources: ["'self'"] },
      styleDirective: { resources: ["'self'"] },
      directives: [
        "default-src 'self'",
        "img-src 'self' data:",
        "font-src 'self'",
        "connect-src 'self'",
        "worker-src 'self'",
        "form-action 'self'",
        "base-uri 'none'",
        "object-src 'none'",
      ],
    },
  },
  env: {
    // Read when the server starts, so one build runs anywhere.
    schema: {
      DATABASE_URL: secret(),
      SITE_URL: secret({ url: true }),
      APP_SECRET: secret({ min: 16 }),
      TICKET_KEYS: secret(),
      TICKET_SIGNING_KEY: envField.number({ context: 'server', access: 'secret', optional: true, min: 0, max: 255, int: true }),
      FAKEBANK_SECRET: secret({ min: 16 }),
      DEMO_STAFF_PASSWORD: secret({ optional: true }),
      TRUSTED_PROXIES: envField.number({ context: 'server', access: 'secret', default: 0, min: 0, max: 5, int: true }),
    },
  },
  devToolbar: { enabled: false },
  vite: { build: { assetsInlineLimit: 0 } },
});
