// Runs position generation off the main thread.
import { generate } from './generator.js';

self.onmessage = (e) => {
  const { id, ...opts } = e.data;
  try {
    self.postMessage({ id, ...generate(opts) });
  } catch (err) {
    self.postMessage({ id, error: String(err && err.message || err) });
  }
};
