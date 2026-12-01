// Worker entry point. Static files in public/ are served by Cloudflare's
// asset layer before this code runs; every /api/* request is forwarded to the
// single "room" Durable Object, which owns all state.

import type { Env } from './types';

export { Room } from './room';

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname.startsWith('/api/')) {
      const room = env.ROOM.get(env.ROOM.idFromName('main'));
      return room.fetch(request);
    }
    return env.ASSETS.fetch(request);
  },
} satisfies ExportedHandler<Env>;
