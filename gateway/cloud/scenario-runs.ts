/**
 * Cloud scenario / OpenAds workflow store access as conversation code sees it.
 *
 * Cloud scenario runs live in PostgreSQL (`createPgScenarioStores`), not on local disk. The cloud
 * bridge registers one `CloudScenarioAccess` per workspace store directory so Pilot turns can read
 * an attached workflow run before sending the turn and write verified turn outputs back afterward.
 * Without a registration (local desktop mode) nothing is looked up here.
 */
import type { AssetVersion, LibraryAsset } from '../../shared/asset-library.ts';
import type { ScenarioRecordStore } from '../../src/contracts/scenario-store.ts';

export type ResolvedCloudScenarioAsset = {
  asset: LibraryAsset;
  version: AssetVersion;
};

export type CloudScenarioAccess = {
  records: ScenarioRecordStore;
  designStudioEnabled: boolean;
  publicOrigin: string;
  resolveAsset?: (ref: { assetId: string; versionId?: string }) => Promise<ResolvedCloudScenarioAsset | null>;
};

const registered = new Map<string, CloudScenarioAccess>();

export function setScenarioAccess(directory: string, access: CloudScenarioAccess | undefined): void {
  if (access) registered.set(directory, access);
  else registered.delete(directory);
}

export function scenarioAccessFor(directory: string): CloudScenarioAccess | undefined {
  return registered.get(directory);
}
