import { Hono } from 'hono';

import { accountRoutes } from './account';
import { albumRoutes, planRoutes } from './albums';
import { authRoutes, requireAccount } from './auth';
import { mediaRoutes } from './media';
import { pageRoutes } from './pages';
import { passkeyLoginRoutes, passkeyRegisterRoutes } from './passkeys';
import type { Platform } from './platform';
import { serverReportRoutes } from './reports';
import { purchaseRoutes } from './purchases';
import { pushRoutes } from './push';
import { uploadRoutes } from './uploads';
import { type AppEnv, HttpError } from './util';

/** The whole server as one request handler, given somewhere to keep its data. */
export function createApp(p: Platform): Hono<AppEnv> {
  const app = new Hono<AppEnv>();

  app.onError((error, c) => {
    if (error instanceof HttpError) return c.json({ error: error.message }, error.status);
    console.error(error);
    return c.json({ error: 'Something went wrong on the server.' }, 500);
  });
  app.notFound((c) => c.json({ error: 'Not found.' }, 404));
  app.use('/api/*', async (c, next) => {
    await next();
    c.header('cache-control', 'no-store');
  });

  // Public: no sign-in needed.
  pageRoutes(app, p);
  authRoutes(app, p);
  passkeyLoginRoutes(app, p);
  serverReportRoutes(app, p);
  planRoutes(app, p);

  // Everything registered below needs a signed-in device.
  app.use('/api/*', async (c, next) => {
    c.set('account', await requireAccount(p, c));
    await next();
  });
  albumRoutes(app, p);
  accountRoutes(app, p);
  passkeyRegisterRoutes(app, p);
  pushRoutes(app, p);
  uploadRoutes(app, p);
  mediaRoutes(app, p);
  purchaseRoutes(app, p);

  return app;
}
