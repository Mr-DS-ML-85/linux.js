/**
 * linux.js — boot off the calling thread.
 *
 * The kernel is a program that runs until it returns. Booting it on the page's
 * main thread therefore blocks that thread for the whole boot, which is
 * exactly what a UI must never do. This module puts the kernel — the emscripten
 * module, its heap, and the pthread workers it spawns — inside one dedicated
 * Worker, and exposes the same adapter surface the main thread already uses.
 *
 * ```
 *   main thread                     kernel worker
 *   ┌──────────────┐   postMessage  ┌─────────────────────────┐
 *   │ Linux API    │ ─────────────► │ lkl.js → lkl.wasm       │
 *   │ WorkerAdapter│ ◄───────────── │ LklAdapter (the real    │
 *   └──────────────┘   result/err   │  one, with syscalls)    │
 *                                  └─────────────────────────┘
 * ```
 *
 * Calls are asynchronous, which the public API already is. Nothing is shared:
 * data crosses as transferred/received copies, so the main thread keeps its
 * heap and the guest keeps its own.
 *
 * License: MIT.
 */

export interface WorkerLike {
  postMessage(msg: unknown, transfer?: unknown[]): void;
  addEventListener?(type: 'message' | 'error', cb: (ev: MessageEvent | ErrorEvent) => void): void;
  on?(type: 'message' | 'error', cb: (data: unknown) => void): void;
  terminate?(): void;
  removeEventListener?(type: string, cb: (ev: unknown) => void): void;
}

export interface WorkerAdapterOptions {
  /** Factory for the worker. Defaults to the browser/Node Worker constructor. */
  createWorker?: () => WorkerLike;
  /** Milliseconds to wait for a single call before rejecting. */
  callTimeout?: number;
}

interface Pending {
  resolve(value: unknown): void;
  reject(err: Error): void;
  timer?: ReturnType<typeof setTimeout>;
}

/**
 * A drop-in replacement for `LklAdapter` whose work happens in a Worker.
 *
 * Every method returns a Promise instead of a value — the public `Linux` API
 * awaits them, so callers see no difference apart from never blocking.
 */
export class WorkerAdapter {
  private worker: WorkerLike;
  private pending = new Map<number, Pending>();
  private nextId = 1;
  private callTimeout: number;
  private ready = false;
  private consoleBuf = '';
  private onOutput?: (chunk: string) => void;

  constructor(opts: WorkerAdapterOptions = {}) {
    this.callTimeout = opts.callTimeout ?? 120_000;
    const factory = opts.createWorker ?? defaultWorkerFactory;
    this.worker = factory();
    const onMessage = (raw: unknown) => {
      const data = (raw as { data?: unknown }).data ?? raw;
      this.handle(data as Record<string, unknown>);
    };
    if (this.worker.addEventListener) {
      this.worker.addEventListener('message', (ev) => onMessage(ev));
      this.worker.addEventListener('error', (ev) => {
        const err = new Error(`kernel worker failed: ${(ev as ErrorEvent).message ?? 'unknown'}`);
        for (const [, p] of this.pending) { if (p.timer) clearTimeout(p.timer); p.reject(err); }
        this.pending.clear();
      });
    } else if (this.worker.on) {
      this.worker.on('message', onMessage);
      this.worker.on('error', (e) => {
        const err = new Error(`kernel worker failed: ${(e as Error)?.toString?.() ?? 'unknown'}`);
        for (const [, p] of this.pending) { if (p.timer) clearTimeout(p.timer); p.reject(err); }
        this.pending.clear();
      });
    }
  }

  /** Console chunks the kernel worker has produced since the last call. */
  onConsole(cb: (chunk: string) => void): void {
    this.onOutput = cb;
  }

  private handle(msg: Record<string, unknown>): void {
    if (msg.t === 'console' && typeof msg.data === 'string') {
      this.consoleBuf += msg.data;
      this.onOutput?.(msg.data);
      return;
    }
    const id = Number(msg.id ?? 0);
    const p = this.pending.get(id);
    if (!p) return;
    this.pending.delete(id);
    if (p.timer) clearTimeout(p.timer);
    if (msg.err) p.reject(new Error(String(msg.err)));
    else p.resolve(msg.value);
  }

  /** Send one operation and wait for its result. */
  private call<T = unknown>(op: string, args: unknown[] = [], transfer: unknown[] = []): Promise<T> {
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      const timer = this.callTimeout > 0
        ? setTimeout(() => {
            this.pending.delete(id);
            reject(new Error(`kernel worker timed out after ${this.callTimeout} ms in ${op}`));
          }, this.callTimeout)
        : undefined;
      this.pending.set(id, { resolve: resolve as (v: unknown) => void, reject, timer });
      this.worker.postMessage({ id, op, args }, transfer);
    });
  }

  // ── the LklAdapter surface, all deferred to the worker ───────────────

  async load(wasmSource?: string): Promise<void> {
    await this.call('load', [wasmSource]);
    this.ready = true;
  }

  async boot(memoryMb: number, cmdline?: string, debug = false): Promise<void> {
    const version = await this.call<string>('boot', [memoryMb, cmdline, debug]);
    this.version = version || 'unknown';
    try { this.threads = await this.call('hostThreads'); } catch { /* older kernel */ }
  }

  async sendInput(bytes: Uint8Array): Promise<number> {
    const copy = bytes.slice();
    return await this.call<number>('sendInput', [copy], [copy.buffer]);
  }

  async hostThreads(): Promise<{ live: number; peak: number }> {
    this.threads = await this.call('hostThreads');
    return this.threads;
  }

  /** Last known thread counts, for synchronous getStats() callers. */
  hostThreadsSync(): { live: number; peak: number } | undefined {
    return this.threads;
  }

  async kernelPanicked(): Promise<boolean> {
    return await this.call('kernelPanicked');
  }

  drainOutput(): string {
    const out = this.consoleBuf;
    this.consoleBuf = '';
    return out;
  }

  async writeFile(path: string, data: Uint8Array | string): Promise<number> {
    const bytes = typeof data === 'string' ? new TextEncoder().encode(data) : data.slice();
    return await this.call<number>('writeFile', [path, bytes], [bytes.buffer]);
  }

  async readFile(path: string): Promise<Uint8Array> {
    const value = await this.call<Uint8Array | ArrayBuffer>('readFile', [path]);
    return value instanceof Uint8Array ? value : new Uint8Array(value);
  }

  async readTextFile(path: string): Promise<string> {
    return new TextDecoder().decode(await this.readFile(path));
  }

  async stat(path: string): Promise<{ mode: number; size: number } | null> {
    return await this.call('stat', [path]);
  }

  async readdir(path: string): Promise<string[]> {
    return await this.call('readdir', [path]);
  }

  async mkdir(path: string): Promise<void> {
    await this.call('mkdir', [path]);
  }

  async rm(path: string, recursive = false): Promise<void> {
    await this.call('rm', [path, recursive]);
  }

  async mount(source: string, target: string, fstype: string, flags = 0, options?: string): Promise<void> {
    await this.call('mount', [source, target, fstype, flags, options]);
  }

  async shutdown(): Promise<void> {
    try { await this.call('shutdown'); } catch { /* already gone */ }
    this.worker.terminate?.();
  }

  isRunning(): boolean {
    return this.ready;
  }

  getKernelVersion(): string {
    return this.version;
  }

  /** Filled in by `boot`; read synchronously like the inline adapter. */
  private version = 'unknown';
  private threads?: { live: number; peak: number };
  setKernelVersion(v: string): void {
    this.version = v;
  }
}

function defaultWorkerFactory(): WorkerLike {
  const g = globalThis as unknown as {
    Worker?: new (url: string | URL, opts?: { type?: string }) => WorkerLike;
    __linuxjsWorkerUrl?: string | URL;
  };
  if (!g.Worker) {
    throw new Error(
      'linux.js: no Worker available in this runtime. Boot with the inline adapter, ' +
      'or provide `createWorker` in WorkerAdapterOptions.',
    );
  }
  const url = g.__linuxjsWorkerUrl ?? new URL('./kernel-worker.js', import.meta.url);
  return new g.Worker(url, { type: 'module' });
}
