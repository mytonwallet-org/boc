import { buildView } from './story';
// @ts-ignore: plain JS module, bundled as is
import { start } from './app.js';

start({ build: (bytes: Uint8Array, name: string) => buildView(bytes, name) });
