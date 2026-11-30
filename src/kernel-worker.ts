/**
 * linux.js — the kernel worker entry point.
 *
 * Everything the kernel needs lives here: the emscripten module instance, its
 * memory, the pthread workers it spawns for kernel threads. The main thread
 * talks to it only through messages, so boot never blocks a UI.
 *
 * Loaded by `WorkerAdapter` as a module worker.
 *
 * License: MIT.
 */

import { LklAdapter } from './lkl-adapter.js';

type Op = {
  id: number;
  op: string;
  args: unknown[];
};

let adapter: LklAdapter | null = null;
let consoleWatch: ReturnType<typeof setInterval> | null = null;
/**
 * Works in a browser module worker and in a Node worker_threads worker, so the
 * boot path can be tested (and run on servers) without a page.
 */
const scope = globalThis as unknown as {
  self?: { postMessage(m: unknown, t?: unknown[]): void; addEventListener(t: string, cb: (e: MessageEvent) => void): void };
  postMessage?: (m: unknown, t?: unknown[]) => void;
  addEventListener?: (t: string, cb: (e: MessageEvent) => void) => void;
};

let post: (msg: unknown, transfer?: unknown[]) => void;
let onMessage: (cb: (data: unknown) => void) => void;

if (scope.self && typeof scope.self.postMessage === 'function') {
  post = (m, t) => scope.self!.postMessage(m, t);
  onMessage = (cb) => scope.self!.addEventListener('message', (e) => cb(e.data));
} else {
  const { parentPort } = await import('node:worker_threads');
  post = (m, t) => parentPort!.postMessage(m, t as readonly import('node:worker_threads').TransferListItem[] | undefined);
  onMessage = (cb) => parentPort!.on('message', cb);
}

/** Forward kernel console output to the main thread as it appears. */
function pumpConsole(): void {
  if (consoleWatch) return;
  consoleWatch = setInterval(() => {
    try {
      const chunk = adapter?.drainOutput();
      if (chunk) post({ t: 'console', data: chunk });
    } catch { /* kernel gone */ }
  }, 50);
}

async function handle(msg: Op): Promise<void> {
  const { id, op, args } = msg;
  try {
    switch (op) {
      case 'load':
        adapter = new LklAdapter();
        await adapter.load(args[0] as string | undefined);
        post({ id, value: null });
        return;
      case 'boot': {
        if (!adapter) throw new Error('load() must be called before boot()');
        // Synchronous by nature: this is the call the whole design exists to
        // keep off the main thread.
        adapter.boot(args[0] as number, args[1] as string | undefined, args[2] as boolean);
        pumpConsole();
        post({ id, value: adapter.getKernelVersion() });
        return;
      }
      case 'sendInput':
        post({ id, value: adapter!.sendInput(args[0] as Uint8Array) });
        return;
      case 'hostThreads':
        post({ id, value: adapter!.hostThreads() });
        return;
      case 'kernelPanicked':
        post({ id, value: adapter!.kernelPanicked() });
        return;
      case 'writeFile':
        post({ id, value: adapter!.writeFile(args[0] as string, args[1] as Uint8Array) });
        return;
      case 'readFile': {
        const bytes = adapter!.readFile(args[0] as string);
        const copy = bytes.slice();
        post({ id, value: copy }, [copy.buffer]);
        return;
      }
      case 'stat':
        post({ id, value: adapter!.stat(args[0] as string) });
        return;
      case 'readdir':
        post({ id, value: adapter!.readdir(args[0] as string) });
        return;
      case 'mkdir':
        adapter!.mkdir(args[0] as string);
        post({ id, value: null });
        return;
      case 'rm':
        adapter!.rm(args[0] as string, args[1] as boolean);
        post({ id, value: null });
        return;
      case 'mount':
        adapter!.mount(args[0] as string, args[1] as string, args[2] as string, args[3] as number, args[4] as string | undefined);
        post({ id, value: null });
        return;
      case 'shutdown':
        if (consoleWatch) clearInterval(consoleWatch);
        consoleWatch = null;
        adapter?.shutdown();
        adapter = null;
        post({ id, value: null });
        return;
      default:
        post({ id, err: `unknown operation: ${op}` });
    }
  } catch (err) {
    post({ id, err: (err as Error)?.message ?? String(err) });
  }
}

onMessage((data) => {
  void handle(data as Op);
});
