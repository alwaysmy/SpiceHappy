/** One pre-sampled MC chunk per worker, with the parent's exact solver choice. */
import { parentPort, workerData } from 'node:worker_threads';
import { restoreNativeWorkerOptions, type NativeWorkerConfig } from './backend.js';
import { runMonteCarloPreSampled } from './montecarlo.js';

const { config, slice } = workerData as {
  config: NativeWorkerConfig;
  slice: Parameters<typeof runMonteCarloPreSampled>[0];
};
const nativeOptions = await restoreNativeWorkerOptions(config);
parentPort!.postMessage(runMonteCarloPreSampled({ ...slice, nativeOptions }));
