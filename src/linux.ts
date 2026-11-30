/**
 * linux.js — Public API.
 *
 * Wraps the LKL kernel running inside WebAssembly with a small,
 * sql.js-style API. License: MIT.
 */

import type { LinuxConfig, ExecResult, DirEntry, LinuxStats } from './types.js';
import { LklAdapter } from './lkl-adapter.js';
import { buildAgent, type AgentConfig, type AgentSandbox } from './agent.js';
import { SnapshotNotSupportedError, type SnapshotV1 } from './snapshot.js';
import { Shell } from './userland.js';
import type { ShellState, GuestProcess, ProgramRunner } from './userland.js';
import { ElfProgram, prefetchView } from './elfloader.js';

/** Structural view of the kernel handle the built-in userland drives. */
type FsHostLike = import('./userland.js').FsHost;

/**
 * Internal injection hook for tests. Not part of the public API.
 * Pass an object that quacks like LklAdapter and Linux will use it
 * instead of instantiating a real one.
 */
export interface LinuxInternalConfig extends LinuxConfig {
  /** @internal */
  __adapter?: LklAdapter;
}

const DEFAULTS: { memory: number; commandTimeout: number; bootTimeout: number } = {
  memory: 128,
  commandTimeout: 30_000,
  bootTimeout: 60_000,
};

const MIN_MEM_MB = 32;
const MAX_MEM_MB = 4096;

/** A running Linux instance backed by the real Linux kernel inside WASM. */
export class Linux {
  /** Reusable userland shell (cwd/env persist between exec calls). */
  private shell?: Shell;

  private adapter: LklAdapter;
  private config: LinuxConfig & typeof DEFAULTS;
  private startTime = 0;
  private cmdCount = 0;
  private _running = false;
  private _kernelVersion?: string;
  /** Kernel console output captured so far (see {@link kernelLog}). */
  private consoleLog = '';
  /** Guest processes started by the built-in shell (the wasm-native model). */
  private processes: GuestProcess[] = [];
  private nextPid = 100;

  private constructor(adapter: LklAdapter, config: LinuxConfig & typeof DEFAULTS) {
    this.adapter = adapter;
    this.config = config;
  }

  /**
   * Create a new Linux instance.
   *
   * Boots the real Linux kernel (LKL compiled to WASM). Resolves once the
   * kernel has run all initcalls and mounted /proc, /sys, /dev, /tmp and
   * /run; the filesystem API is usable immediately. There is no guest
   * shell (see {@link ExecNotSupportedError}).
   */
  static async create(config: LinuxConfig = {}): Promise<Linux> {
    const cfg = { ...DEFAULTS, ...config };
    const memoryMb = Math.max(MIN_MEM_MB, Math.min(cfg.memory, MAX_MEM_MB));

    const adapter = (config as LinuxInternalConfig).__adapter ?? new LklAdapter();
    const linux = new Linux(adapter, cfg);

    try {
      const wasmSource = typeof cfg.wasmBinary === 'string' ? cfg.wasmBinary : undefined;
      await adapter.load(wasmSource);
      adapter.boot(memoryMb, cfg.kernelCmdline, cfg.debug === true);
      linux.captureConsole();
    } catch (err) {
      cfg.onCrash?.(err as Error);
      try { adapter.shutdown(); } catch { /* ignore */ }
      throw err;
    }

    linux.startTime = Date.now();
    linux._running = true;

    try {
      linux._kernelVersion = adapter.getKernelVersion();
    } catch { /* /proc not mounted yet — ignore */ }

    cfg.onReady?.();
    return linux;
  }

  /**
   * Execute a shell command inside the guest.
   *
   * Not available in this build: the kernel runs in library mode with no
   * userland, so this always rejects with {@link ExecNotSupportedError}.
   * The signature is kept so callers can feature-detect.
   */
  async exec(command: string, timeout?: number): Promise<ExecResult> {
    this.assertRunning();
    const startTime = Date.now();
    const work = this.shellSession().run(command);
    if (!timeout || timeout <= 0) {
      const r = await work;
      return {
        stdout: r.stdout,
        stderr: r.stderr,
        exitCode: r.exitCode,
        timedOut: false,
        duration: Date.now() - startTime,
      };
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeoutPromise = new Promise<'timeout'>((resolve) => {
      timer = setTimeout(() => resolve('timeout'), timeout);
    });
    try {
      const raced = await Promise.race([work, timeoutPromise]);
      if (raced === 'timeout') {
        return { stdout: '', stderr: `timed out after ${timeout} ms\n`, exitCode: -1, timedOut: true, duration: Date.now() - startTime };
      }
      return {
        stdout: raced.stdout,
        stderr: raced.stderr,
        exitCode: raced.exitCode,
        timedOut: false,
        duration: Date.now() - startTime,
      };
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  /**
   * A persistent shell session: cwd and environment survive between calls, the
   * way an interactive login shell keeps them.
   */
  shellSession(state?: Partial<ShellState>): Shell {
    this.assertRunning();
    if (!this.shell || state) {
      this.shell = new Shell(this as unknown as FsHostLike, state ?? { cwd: '/', env: {} });
      this.shell.programs = this.programRunner();
    }
    return this.shell;
  }

  /**
   * Stream a command's output in line-sized chunks. The userland runs to
   * completion first (kernel syscalls cannot be pre-empted), then lines are
   * yielded so callers never have to hold the whole result themselves.
   */
  async *stream(command: string, opts: { timeout?: number } = {}): AsyncIterableIterator<string> {
    const r = await this.exec(command, opts.timeout);
    if (r.stderr) yield r.stderr;
    const lines = r.stdout.match(/[^\n]*\n|[^\n]+$/g) ?? [];
    for (const line of lines) yield line;
  }

  /** Write a file via direct kernel syscalls (no shell roundtrip). */
  async writeFile(path: string, content: string | Uint8Array): Promise<ExecResult> {
    this.assertRunning();
    const startTime = Date.now();

    try {
      const dir = path.substring(0, path.lastIndexOf('/'));
      if (dir && !(await this.exists(dir))) {
        this.adapter.mkdir(dir);
      }
      this.adapter.writeFile(path, content);
      return ok(startTime);
    } catch (err) {
      return fail(startTime, err as Error);
    }
  }

  async readFile(path: string): Promise<string> {
    this.assertRunning();
    return this.adapter.readTextFile(path);
  }

  async readBinary(path: string): Promise<Uint8Array> {
    this.assertRunning();
    return this.adapter.readFile(path);
  }

  /** Stat a path through the kernel. Resolves to null if it does not exist. */
  async stat(path: string): Promise<{ mode: number; size: number; isDirectory: boolean } | null> {
    this.assertRunning();
    const st = this.adapter.stat(path);
    if (!st) return null;
    return { ...st, isDirectory: (st.mode & 0o170000) === 0o040000 };
  }

  async readdir(path: string): Promise<DirEntry[]> {
    this.assertRunning();
    const names = this.adapter.readdir(path);
    const out: DirEntry[] = [];
    for (const name of names) {
      const full = path === '/' ? `/${name}` : `${path}/${name}`;
      const st = this.adapter.stat(full);
      out.push({
        name,
        isDirectory: st ? (st.mode & 0o170000) === 0o040000 : false,
        size: st?.size ?? 0,
        mode: st?.mode ?? 0,
      });
    }
    return out;
  }

  async exists(path: string): Promise<boolean> {
    this.assertRunning();
    return this.adapter.stat(path) !== null;
  }

  async rm(path: string, recursive = false): Promise<ExecResult> {
    this.assertRunning();
    const startTime = Date.now();
    try {
      this.adapter.rm(path, recursive);
      return ok(startTime);
    } catch (err) {
      return fail(startTime, err as Error);
    }
  }

  async mkdir(path: string): Promise<ExecResult> {
    this.assertRunning();
    const startTime = Date.now();
    try {
      this.adapter.mkdir(path);
      return ok(startTime);
    } catch (err) {
      return fail(startTime, err as Error);
    }
  }

  /**
   * Copy a file (or, with `recursive`, a directory tree) through kernel
   * syscalls. Copying a directory without `recursive` fails, like cp(1).
   */
  async cp(src: string, dest: string, recursive = false): Promise<ExecResult> {
    this.assertRunning();
    const startTime = Date.now();
    try {
      this.copyPath(src, dest, recursive);
      return ok(startTime);
    } catch (err) {
      return fail(startTime, err as Error);
    }
  }

  /**
   * Is `command` runnable — a built-in, or a program installed on the guest PATH?
   */
  async which(command: string): Promise<boolean> {
    this.assertRunning();
    const { BUILTINS } = await import('./userland.js');
    if (BUILTINS.includes(command)) return true;
    return (await this.programRunner().resolve(command, '/usr/bin:/bin')) !== null;
  }

  /**
   * Kernel console output (printk) captured since boot. With the default
   * `quiet` cmdline this is warnings and worse; pass
   * `kernelCmdline: 'loglevel=8'` for everything.
   */
  kernelLog(): string {
    if (this._running) this.captureConsole();
    return this.consoleLog;
  }

  getKernelVersion(): string {
    return this._kernelVersion || 'unknown';
  }

  get running(): boolean {
    return this._running;
  }

  get kernelVersion(): string {
    return this._kernelVersion || 'unknown';
  }

  /** Processes the built-in shell has started (running and recently exited). */
  listProcesses(): GuestProcess[] {
    return this.processes.map((p) => ({ ...p }));
  }

  /**
   * The wasm-native process model: a name that is not a built-in is looked up on
   * PATH and executed with the ELF/wasm loader. The program's file syscalls are
   * served from this kernel's real filesystem (a bounded view is taken before it
   * starts) and anything it writes is committed back afterwards.
   */
  private programRunner(): ProgramRunner {
    const self = this;
    const VIEW_MAX = 8 * 1024 * 1024;
    return {
      async resolve(name: string, pathEnv: string): Promise<string | null> {
        for (const dir of pathEnv.split(':')) {
          if (!dir) continue;
          const candidate = `${dir === '/' ? '' : dir}/${name}`;
          try {
            const st = await self.stat(candidate);
            if (st && !st.isDirectory) return candidate;
          } catch { /* keep looking */ }
        }
        return null;
      },

      async run(path: string, argv: string[], stdin: string, _env: Record<string, string>) {
        const program = ElfProgram.parse(await self.readBinary(path));
        const view = await prefetchView(
          async (dir) => (await self.readdir(dir)).map((e) => ({ name: e.name, isDirectory: e.isDirectory })),
          (file) => self.readBinary(file),
          VIEW_MAX,
        );
        // procfs is synthesised per run, so hand the program live values.
        for (const procPath of ['/proc/version', '/proc/uptime', '/proc/cpuinfo']) {
          try { view.set(procPath, new TextEncoder().encode(await self.readFile(procPath))); } catch { /* absent */ }
        }

        const proc: GuestProcess = {
          pid: self.nextPid++,
          name: path.split('/').pop() || path,
          cmd: argv.join(' '),
          startedAt: Date.now(),
          state: 'running',
        };
        self.processes.push(proc);
        if (self.processes.length > 32) self.processes.splice(0, self.processes.length - 32);

        const t0 = Date.now();
        let result;
        try {
          result = await program.run(argv, view, { stdin });
        } catch (err) {
          proc.state = 'exited';
          proc.exitCode = 126;
          proc.ms = Date.now() - t0;
          return { stdout: '', stderr: `${proc.name}: ${(err as Error).message}\n`, exitCode: 126, wrote: false };
        }

        let wrote = false;
        for (const changed of result.changedPaths) {
          const data = view.get(changed);
          if (!data) continue;
          try {
            await self.writeFile(changed, data);
            wrote = true;
          } catch { /* best effort */ }
        }

        proc.state = 'exited';
        proc.exitCode = result.exitCode;
        proc.ms = Date.now() - t0;
        return { stdout: result.stdout, stderr: result.stderr, exitCode: result.exitCode, wrote };
      },

      processes(): GuestProcess[] {
        return self.processes;
      },
    };
  }

  getStats(): LinuxStats {    return {
      uptime: this._running ? Date.now() - this.startTime : 0,
      memoryTotal: this.config.memory * 1024 * 1024,
      running: this._running,
      commandsExecuted: this.cmdCount,
      kernelVersion: this._kernelVersion,
      hostThreads: this._running ? this.adapter.hostThreads?.() : undefined,
    };
  }

  async shutdown(): Promise<void> {
    if (!this._running) return;
    this._running = false;
    this.adapter.shutdown();
  }

  async kill(): Promise<void> {
    this._running = false;
    this.adapter.shutdown();
  }

  // ─── Agent sandbox ──────────────────────────────────────────────────

  /**
   * Build an AI-agent sandbox bound to this instance.
   * Multiple agents can share the same Linux; they serialize on the shell.
   */
  agent(config: AgentConfig = {}): AgentSandbox {
    this.assertRunning();
    return buildAgent(this, config);
  }

  // ─── Snapshot / restore ─────────────────────────────────────────────

  /**
   * Capture a snapshot for sub-100ms cold starts.
   * Not yet supported by upstream LKL; throws {@link SnapshotNotSupportedError}.
   */
  async snapshot(): Promise<SnapshotV1> {
    throw new SnapshotNotSupportedError();
  }

  /**
   * Restore from a snapshot produced by {@link snapshot}.
   * Not yet supported by upstream LKL; throws {@link SnapshotNotSupportedError}.
   */
  static async restore(_snapshot: SnapshotV1, _config?: LinuxConfig): Promise<Linux> {
    throw new SnapshotNotSupportedError();
  }

  // ─── Internals ───────────────────────────────────────────────────────

  private assertRunning(): void {
    if (!this._running) {
      throw new Error('Linux instance is not running. Create one with Linux.create()');
    }
  }

  /** Pull pending console output into the log and the onOutput hook. */
  private captureConsole(): void {
    const chunk = this.adapter.drainOutput();
    if (chunk) {
      this.consoleLog += chunk;
      this.config.onOutput?.(chunk);
    }
  }

  private copyPath(src: string, dest: string, recursive: boolean): void {
    const st = this.adapter.stat(src);
    if (!st) throw new Error(`cp: '${src}': No such file or directory`);
    if ((st.mode & 0o170000) === 0o040000) {
      if (!recursive) throw new Error(`cp: -r not specified; omitting directory '${src}'`);
      this.adapter.mkdir(dest);
      for (const name of this.adapter.readdir(src)) {
        this.copyPath(joinPath(src, name), joinPath(dest, name), true);
      }
      return;
    }
    this.adapter.writeFile(dest, this.adapter.readFile(src));
  }
}

function ok(start: number): ExecResult {
  return { stdout: '', stderr: '', exitCode: 0, timedOut: false, duration: Date.now() - start };
}

function fail(start: number, err: Error): ExecResult {
  return { stdout: '', stderr: err.message, exitCode: 1, timedOut: false, duration: Date.now() - start };
}

function joinPath(dir: string, name: string): string {
  return dir.endsWith('/') ? `${dir}${name}` : `${dir}/${name}`;
}

export default Linux;
