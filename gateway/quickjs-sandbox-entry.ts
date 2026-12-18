import {
  newQuickJSWASMModuleFromVariant,
  newVariant,
  type QuickJSSyncVariant,
  type QuickJSWASMModule,
} from 'quickjs-emscripten-core';
import releaseSyncPkg from '@jitl/quickjs-wasmfile-release-sync';

const releaseSync = (
  'default' in releaseSyncPkg ? releaseSyncPkg.default : releaseSyncPkg
) as QuickJSSyncVariant;

export async function loadQuickJsWasm(wasmLocation?: string): Promise<QuickJSWASMModule> {
  const variant = wasmLocation ? newVariant(releaseSync, { wasmLocation }) : releaseSync;
  return newQuickJSWASMModuleFromVariant(variant);
}
