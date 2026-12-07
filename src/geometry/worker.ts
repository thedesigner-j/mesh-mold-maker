// Web worker: owns the manifold WASM module and builds parts off the main thread.
import Module from 'manifold-3d';
import type { ManifoldToplevel } from 'manifold-3d';
import type { WorkerRequest, WorkerResponse } from '../types';
import { buildAll } from './build';

let wasmPromise: Promise<ManifoldToplevel> | null = null;
function getWasm() {
  if (!wasmPromise) {
    wasmPromise = Module().then((w) => {
      w.setup();
      return w;
    });
  }
  return wasmPromise;
}

self.onmessage = async (ev: MessageEvent<WorkerRequest>) => {
  const req = ev.data;
  if (req.type !== 'build') return;
  try {
    const wasm = await getWasm();
    const { parts, info, warnings } = buildAll(wasm, req.settings, req.pattern);
    const msg: WorkerResponse = { type: 'result', id: req.id, parts, info, warnings };
    const transfer = parts.flatMap((p) => [p.positions.buffer, p.indices.buffer]);
    (self as unknown as Worker).postMessage(msg, transfer);
  } catch (err) {
    const msg: WorkerResponse = { type: 'error', id: req.id, message: err instanceof Error ? err.message : String(err) };
    (self as unknown as Worker).postMessage(msg);
  }
};
