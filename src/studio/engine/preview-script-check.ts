import { parentPort, workerData } from 'node:worker_threads';
import { newQuickJSWASMModuleFromVariant, newVariant, type QuickJSSyncVariant } from 'quickjs-emscripten-core';
import release from '@jitl/quickjs-wasmfile-release-sync';

// Keep the compiler and its linear memory local to one syntax check. The WASM
// limit includes the input copy and allocations outside the QuickJS runtime.
const wasmMemory = new WebAssembly.Memory({ initial: 256, maximum: 12288 });
const variant = ('default' in release ? release.default : release) as QuickJSSyncVariant;
const module = await newQuickJSWASMModuleFromVariant(newVariant(variant, { wasmMemory }));
const context = module.newContext();
context.runtime.setMemoryLimit(256 * 1024 * 1024);
try {
  // Only compile classic scripts. Never evaluate project code on the server.
  const result = context.evalCode(workerData, 'preview.js', { type: 'global', compileOnly: true, strip: true });
  try {
    parentPort!.postMessage(!result.error);
  } finally {
    result.dispose();
  }
} finally {
  context.dispose();
}
