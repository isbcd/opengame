import type { AuthContext } from '../../src/contracts/auth.ts';
import { createDbHandle } from '../../src/db/client.ts';
import { parseConfig } from '../../src/infra/config.ts';
import { createAssetRoutes } from '../../src/routes/assets.ts';
import { AssetLibraryService } from '../../src/services/asset-library-service.ts';
import { createLibraryQuotaGuard } from '../../src/services/library-quota-ledger.ts';
import { MemoryStorage } from './asset-cas-storage-fixture.ts';

// The parent terminates this API process at the boundary between the database commit and Redis.
process.once('message', async ({ connectionString, auth, id, key, input }: {
  connectionString: string; auth: AuthContext; id: string; key: string; input: object;
}) => {
  const { db } = createDbHandle({ connectionString });
  const storage = new MemoryStorage();
  await storage.putObject(key, 'assembled', 'image/png');
  const config = parseConfig({
    APP_PRODUCT: 'opengame', AUTH_MODE: 'dev', MODEL_GATEWAY_MODE: 'mock',
    DATABASE_URL: connectionString, REDIS_URL: 'redis://localhost', LIBRARY_QUOTA_HARD_BLOCK_ENABLED: 'true',
  } as NodeJS.ProcessEnv);
  const assetService = new AssetLibraryService({
    db, storage, libraryQuota: createLibraryQuotaGuard({ db, config }),
    queues: { enqueueMediaIngest: async () => {
      process.send!('before-add');
      return new Promise<never>(() => {});
    } },
  });
  const routes = createAssetRoutes({ assetService, getAuth: () => auth });
  const result = await routes.request('/uploads/' + id + '/confirm', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(input),
  });
  process.send!(result.status);
});
