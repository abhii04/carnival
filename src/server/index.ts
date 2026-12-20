import { app } from './app';
import { serveAsset } from './assets';
import type { Env } from './hub';
import { emitApprovalDecided, processDueDeliveries } from './notify';
import { expireApprovals } from './hub';

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const { pathname } = new URL(request.url);
    if (pathname.startsWith('/api/') || pathname === '/mcp'
      || pathname.startsWith('/.well-known/') || pathname.startsWith('/oauth/')) {
      return app.fetch(request, env, ctx);
    }
    if (env.ASSETS) return serveAsset(env.ASSETS, request);
    return new Response('Carnival API. Build the PWA (npm run build) to serve the UI.', { status: 200 });
  },

  /** Cron (every minute): retry push deliveries; expire stale approvals + notify agents. */
  async scheduled(_event: ScheduledEvent, env: Env, ctx: ExecutionContext): Promise<void> {
    ctx.waitUntil((async () => {
      const expired = await expireApprovals(env.DB).catch(() => []);
      for (const approval of expired) {
        await emitApprovalDecided(env, approval).catch(() => undefined);
      }
      await processDueDeliveries(env).catch(() => undefined);
    })());
  },
};
