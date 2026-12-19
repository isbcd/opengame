import type { Pool } from 'pg';
import { z } from 'zod';
import type { Amr } from '../auth/amr.ts';
import { id, issue, router, subject } from './access.ts';
import { serviceSecret, withTurn } from './grants.ts';
import { kernel } from './kernel.ts';
import { media } from './media.ts';
import { quotes } from './quotes.ts';

export function pilot(db: Pool, amr: Amr, env: NodeJS.ProcessEnv) {
  const pricing = media(env);
  const sessions = router()
    .use('*', async (c, next) => {
      serviceSecret(env, c.req.raw.headers);
      await next();
    })
    .post('/sessions', async (c) => {
      const { projectId } = z.strictObject({ projectId: id }).parse(await c.req.json());
      const { credentialId, expiresAt } = await issue(db, c, projectId, 'pilot', true);
      return c.json({ sessionId: credentialId, expiresAt }, 201);
    })
    .delete('/sessions/:session', async (c) => {
      const actor = await subject(db, c, id.parse(c.req.param('session')));
      await db.query('UPDATE tv_mcp_credentials SET revoked_at=clock_timestamp() WHERE credential_id=$1', [
        actor.credentialId,
      ]);
      return c.body(null, 204);
    })
    .post('/sessions/:session/turns', async (c) => {
      const actor = await subject(db, c, id.parse(c.req.param('session')));
      const turn = z.strictObject({ name: id, arguments: z.record(z.string(), z.unknown()) }).parse(await c.req.json());
      const result = await withTurn(env, c.req.raw.headers, amr, actor, (check) =>
        kernel(db, pricing, actor, check).execute(turn.name, turn.arguments),
      );
      return c.json({ result });
    });
  return router()
    .route('/pilot', sessions)
    .route('/', quotes(db, amr, pricing, env.SESSION_SECRET!));
}
