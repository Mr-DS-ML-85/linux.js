/**
 * linux.js — built-in userland.
 *
 * The upstream limitation was: "there is no guest userland, so exec() rejects".
 * A wasm32 ELF userland would need a cross toolchain plus a wasm-native process
 * model inside the kernel, so this module takes the other road: a busybox-shaped
 * shell implemented in JavaScript that performs **every file operation through
 * the real kernel** (the same `lkl_sys_*` calls `readFile`/`writeFile`/`stat`/
 * `readdir`/`mkdir`/`rm` already use). Nothing is faked: `ls`, `cat`, `cp`,
 * `rm -r`, redirects and pipes all hit the kernel's VFS, procfs included.
 *
 * What it is not: ELF binaries. There is no `/bin/ls` inside the guest; the
 * commands live here. Anything that needs a real foreign binary still needs a
 * wasm-native loader in the kernel.
 *
 * License: MIT.
 */

import type { ExecResult } from './types.js';

/** The subset of the Linux handle the shell needs. */
export interface FsHost {
  readFile(path: string): Promise<string>;
  readBinary(path: string): Promise<Uint8Array>;
  writeFile(path: string, content: string | Uint8Array): Promise<ExecResult>;
  stat(path: string): Promise<{ mode: number; size: number; isDirectory: boolean } | null>;
  readdir(path: string): Promise<{ name: string; isDirectory: boolean; size: number; mode: number }[]>;
  mkdir(path: string): Promise<ExecResult>;
  rm(path: string, recursive?: boolean): Promise<ExecResult>;
  cp(src: string, dest: string, recursive?: boolean): Promise<ExecResult>;
  exists(path: string): Promise<boolean>;
  getKernelVersion(): string;
}

/**
 * A guest process. The kernel schedules threads; this table is our view of the
 * userland's own processes — the shell itself plus every binary it starts
 * through the ELF loader.
 */
export interface GuestProcess {
  pid: number;
  name: string;
  cmd: string;
  startedAt: number;
  state: 'running' | 'exited';
  exitCode?: number;
  ms?: number;
}

/**
 * Executes a program file. Implemented by the host with the ELF/wasm loader, so
 * a "process" here is real code running natively, with its file syscalls going
 * to the guest kernel.
 */
export interface ProgramRunner {
  /** Resolve a bare name against PATH using the guest filesystem. */
  resolve(name: string, pathEnv: string): Promise<string | null>;
  /** Start it. argv[0] is the program path. */
  run(path: string, argv: string[], stdin: string, env: Record<string, string>):
    Promise<{ stdout: string; stderr: string; exitCode: number; wrote: boolean }>;
  /** Processes known to this shell (for ps). */
  processes(): GuestProcess[];
}

export interface ShellState {
  cwd: string;
  env: Record<string, string>;
  /** Set by `exit`; the caller decides what to do with it. */
  exited?: boolean;
  /** `$?` — exit status of the previous statement. */
  lastStatus?: number;
}

export interface ShellResult {
  stdout: string;
  stderr: string;
  exitCode: number;
  /** Filesystem snapshot counter so callers can detect writes cheaply. */
  wrote: boolean;
}

export const BUILTINS = [
  'epkg', 'cat', 'cd', 'cp', 'date', 'df', 'echo', 'env', 'exit', 'export', 'false',
  'find', 'free', 'grep', 'head', 'help', 'hostname', 'id', 'ls', 'mkdir',
  'mount', 'mv', 'pwd', 'rm', 'stat', 'tail', 'touch', 'true', 'uname', 'wc',
  'which', 'whoami',
];

const HELP = `linux.js built-in userland (commands run against the real kernel VFS)

  file        ls [-l] [path]  cat <f>  cp [-r] a b  mv a b  rm [-r] f  touch f
              mkdir p  stat f  find [path] [-name pat]  wc <f>  head/tail [-n N] f
  text        echo [text] [>file]  grep <pat> [file]
  system      uname [-a]  df  free  ps  mount  env  export K=V  date  id  whoami
              hostname  which <cmd>  pwd  cd [dir]
  packages    epkg list  epkg search [q]  epkg install <n>  epkg remove <n>  epkg run <n> [a]
  shell       <cmd> | <cmd>   cmd > file   cmd >> file   cmd1 && cmd2   cmd1 ; cmd2
  other       help  exit
`;

/** Naive absolute-path resolver (the shell has no symlinks). */
export function resolvePath(path: string, cwd: string): string {
  const abs = path.startsWith('/') ? path : `${cwd.replace(/\/$/, '')}/${path}`;
  const parts: string[] = [];
  for (const seg of abs.split('/')) {
    if (!seg || seg === '.') continue;
    if (seg === '..') parts.pop();
    else parts.push(seg);
  }
  return '/' + parts.join('/');
}

/** Split a command line into words, honouring '...' and "..." quoting. */
export function tokenize(line: string): string[] {
  const out: string[] = [];
  const re = /"((?:[^"\\]|\\.)*)"|'([^']*)'|(\S+)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(line))) {
    out.push(m[1] !== undefined ? m[1].replace(/\\(.)/g, '$1') : m[2] !== undefined ? m[2] : m[3]);
  }
  return out;
}


/** One simple command: a program plus its arguments (after redirection). */
interface SimpleCommand {
  argv: string[];
  stdinFrom?: string;
  stdoutTo?: string;
  stdoutAppend?: boolean;
}

function parseStage(stage: string): SimpleCommand {
  let text = stage.trim();
  const cmd: SimpleCommand = { argv: [] };
  const redir = text.match(/^(.*?)(>>?)\s*(\S+)\s*$/);
  if (redir) {
    text = redir[1];
    if (redir[2] === '>>') {
      cmd.stdoutAppend = true;
      cmd.stdoutTo = redir[3];
    } else {
      cmd.stdoutTo = redir[3];
    }
  }
  const input = text.match(/^(.*?)\s*<\s*(\S+)\s*$/);
  if (input) {
    text = input[1];
    cmd.stdinFrom = input[2];
  }
  // `(cmd)` — a subshell is the same shell here; strip the grouping parens.
  let body = text.trim();
  while (body.startsWith('(') && body.endsWith(')')) {
    body = body.slice(1, -1).trim();
  }
  cmd.argv = tokenize(body);
  return cmd;
}

export interface EpkgBridge {
  list(): { name: string; version: string; runtime: string; bytes: number }[];
  available(q?: string): { name: string; version: string; description?: string }[];
  install(name: string, log: (l: string) => void): Promise<unknown>;
  remove(name: string): Promise<void>;
  run(name: string, argv: string[]): Promise<{ stdout: string; stderr: string; exitCode: number }>;
}

/** The shell: keeps cwd/env across invocations, like a login session. */
export class Shell {
  state: ShellState;
  private host: FsHost;
  /** Set by the host when `epkg` is available. */
  epkg?: EpkgBridge;
  /** Set by the host to run compiled binaries (the wasm-native process model). */
  programs?: ProgramRunner;
  /** Next pid handed to a program the shell starts. */
  nextPid = 100;

  constructor(host: FsHost, state?: Partial<ShellState>) {
    this.host = host;
    this.state = {
      cwd: state?.cwd ?? '/',
      env: {
        HOME: '/root',
        PATH: '/usr/bin:/bin',
        SHELL: '/bin/sh',
        USER: 'root',
        ...(state?.env ?? {}),
      },
    };
  }

  get prompt(): string {
    return `root@linuxjs:${this.state.cwd}#`;
  }

  /** Run one command line (pipes, &&, ;, redirections). */
  async run(line: string, stdin = ''): Promise<ShellResult> {
    let stdout = '';
    let stderr = '';
    let exitCode = 0;
    let wrote = false;

    for (const stmt of this.splitTop(line, ';').map((s) => s.trim()).filter(Boolean)) {
    for (const sequence of this.splitTop(stmt, '&&').map((s) => s.trim()).filter(Boolean)) {
      let stageIn = '';
      let stageOut = '';
      let stageErr = '';
      let stageCode = 0;

      for (const stage of sequence.split('|')) {
        const cmd = parseStage(stage);
        if (!cmd.argv.length) continue;
        cmd.argv = await this.expandWords(cmd.argv);
        let input = stageIn;
        if (cmd.stdinFrom) {
          try { input = await this.host.readFile(resolvePath(cmd.stdinFrom, this.state.cwd)); }
          catch (e) { stageErr += `sh: ${(e as Error).message}\n`; stageCode = 1; }
        }
        const r = await this.execOne(cmd.argv, input);
        stageOut += r.stdout;
        stageErr += r.stderr;
        stageCode = r.exitCode;
        stageIn = r.stdout;
        if (r.wrote) wrote = true;
      }

      if (parseStage(sequence.split('|').pop() || '').stdoutTo) {
        const dest = parseStage(sequence.split('|').pop()!).stdoutTo!;
        const append = parseStage(sequence.split('|').pop()!).stdoutAppend;
        const path = resolvePath(dest, this.state.cwd);
        const prev = append ? await this.safeRead(path) : '';
        const res = await this.host.writeFile(path, prev + stageOut);
        if (!res || res.exitCode !== 0) {
          stageErr += `sh: cannot write ${dest}\n`;
          stageCode = 1;
        }
        wrote = true;
        stageOut = '';
      }

      stdout += stageOut;
      stderr += stageErr;
      exitCode = stageCode;
      if (exitCode !== 0) break;   // && short-circuits on failure
    }
    this.state.lastStatus = exitCode;
    if (this.state.exited) break;
    }

    return { stdout, stderr, exitCode, wrote };
  }

  /** Expand `$VAR`, `${VAR}`, `$?` and `$(command)` in each word. */
  private async expandWords(words: string[]): Promise<string[]> {
    const out: string[] = [];
    for (const w of words) {
      let text = w;
      const sub = /\$\(([^)]*)\)/;
      let m: RegExpExecArray | null;
      while ((m = sub.exec(text))) {
        const r = await this.run(m[1]);
        text = text.replace(m[0], r.stdout.replace(/\n+$/, ''));
      }
      text = text.replace(/\$\?/g, String(this.state.lastStatus ?? 0));
      text = text.replace(/\$\{(\w+)\}/g, (_, n: string) => this.state.env[n] ?? '');
      text = text.replace(/\$(\w+)/g, (_, n: string) => this.state.env[n] ?? '');
      out.push(text);
    }
    return out;
  }

  private splitTop(line: string, sep: string): string[] {
    // split on `sep` outside quotes
    const parts: string[] = [];
    let cur = '';
    let quote: string | null = null;
    for (let i = 0; i < line.length; i++) {
      const ch = line[i];
      if (quote) {
        cur += ch;
        if (ch === quote) quote = null;
        continue;
      }
      if (ch === '"' || ch === "'") { quote = ch; cur += ch; continue; }
      if (line.startsWith(sep, i)) { parts.push(cur); cur = ''; i += sep.length - 1; continue; }
      cur += ch;
    }
    parts.push(cur);
    return parts;
  }

  private async safeRead(path: string): Promise<string> {
    try { return await this.host.readFile(path); } catch { return ''; }
  }

  /** Execute one simple command; input is stdin. */
  async execOne(argv: string[], stdin: string): Promise<ShellResult> {
    // `NAME=value` on its own stores an environment variable.
    const assign = argv[0]?.match(/^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/);
    if (assign) {
      this.state.env[assign[1]] = assign[2];
      return { stdout: '', stderr: '', exitCode: 0, wrote: false };
    }
    // `(cmd)` grouping: a subshell here is simply the same shell.
    if (argv.length === 1 && argv[0].startsWith('(') && argv[0].endsWith(')')) {
      const inner = await this.run(argv[0].slice(1, -1));
      return { stdout: inner.stdout, stderr: inner.stderr, exitCode: inner.exitCode, wrote: inner.wrote };
    }
    const name = argv[0];
    const args = argv.slice(1);
    const ok = (out: string): ShellResult => ({ stdout: out, stderr: '', exitCode: 0, wrote: false });
    const bad = (msg: string): ShellResult => ({ stdout: '', stderr: `${name}: ${msg}\n`, exitCode: 1, wrote: false });
    const cwd = this.state.cwd;

    switch (name) {
      case 'help': return ok(HELP);
      case 'pwd': return ok(cwd + '\n');
      case 'whoami': case 'id': return ok(`${this.state.env.USER} uid=0(root) gid=0(root) groups=0(root)\n`);
      case 'hostname': return ok('linuxjs\n');
      case 'date': return ok(new Date().toUTCString() + '\n');
      case 'true': return ok('');
      case 'false': return { stdout: '', stderr: '', exitCode: 1, wrote: false };
      case 'env': {
        // `env K=V cmd ...` runs cmd with those variables set for this call.
        const sets = args.filter((a) => /^[A-Za-z_]\w*=/.test(a));
        if (args.length > sets.length) {
          const rest = args.slice(sets.length);
          const saved: Record<string, string | undefined> = {};
          for (const kv of sets) {
            const i = kv.indexOf('=');
            const k = kv.slice(0, i);
            saved[k] = this.state.env[k];
            this.state.env[k] = kv.slice(i + 1);
          }
          const r = rest.length
            ? await this.execOne(rest, stdin)
            : { stdout: '', stderr: '', exitCode: 0, wrote: false };
          for (const [k, v] of Object.entries(saved)) {
            if (v === undefined) delete this.state.env[k];
            else this.state.env[k] = v;
          }
          return r;
        }
        return ok(Object.entries(this.state.env).map(([k, v]) => `${k}=${v}`).join('\n') + '\n');
      }
      case 'export': {
        for (const a of args) {
          const i = a.indexOf('=');
          if (i > 0) this.state.env[a.slice(0, i)] = a.slice(i + 1);
        }
        return ok('');
      }
      case 'cd': {
        const target = resolvePath(args[0] || this.state.env.HOME, cwd);
        const st = await this.host.stat(target);
        if (!st) return bad(`no such directory: ${args[0] ?? ''}`);
        if (!st.isDirectory) return bad(`not a directory: ${args[0]}`);
        this.state.cwd = target;
        return ok('');
      }
      case 'ls': {
        const long = args.some((a) => a.startsWith('-') && a.includes('l'));
        const all = args.some((a) => a.startsWith('-') && a.includes('a'));
        const target = resolvePath(args.find((a) => !a.startsWith('-')) || '.', cwd);
        const st = await this.host.stat(target);
        if (!st) return bad(`${args[0] ?? target}: no such file or directory`);
        if (!st.isDirectory) return ok(baseName(target) + '\n');
        let entries = await this.host.readdir(target);
        if (!all) entries = entries.filter((e) => !e.name.startsWith('.'));
        entries.sort((a, b) => a.name.localeCompare(b.name));
        if (!long) {
          return ok(entries.map((e) => (e.isDirectory ? e.name + '/' : e.name)).join('  ') + '\n');
        }
        const lines = entries.map((e) => {
          const mode = e.isDirectory ? 'drwxr-xr-x' : '-rw-r--r--';
          return `${mode} 1 root root ${String(e.size).padStart(6)} ${e.name}${e.isDirectory ? '/' : ''}`;
        });
        return ok(`total ${entries.length}\n` + lines.join('\n') + '\n');
      }
      case 'cat': {
        if (!args.length) return ok(stdin);
        let out = '';
        for (const a of args) {
          try { out += await this.host.readFile(resolvePath(a, cwd)); }
          catch { return bad(`${a}: no such file`); }
        }
        return ok(out);
      }
      case 'echo': {
        const text = args.join(' ');
        return ok(text + '\n');
      }
      case 'touch': {
        if (!args.length) return bad('missing operand');
        const path = resolvePath(args[0], cwd);
        if (await this.host.exists(path)) return ok('');
        const r = await this.host.writeFile(path, '');
        if (r.exitCode !== 0) return bad(r.stderr || 'cannot create');
        return { stdout: '', stderr: '', exitCode: 0, wrote: true };
      }
      case 'mkdir': {
        if (!args.length) return bad('missing operand');
        const r = await this.host.mkdir(resolvePath(args[0], cwd));
        if (r.exitCode !== 0) return bad(r.stderr || 'cannot create directory');
        return { stdout: '', stderr: '', exitCode: 0, wrote: true };
      }
      case 'rm': {
        const recursive = args.some((a) => a.startsWith('-') && (a.includes('r') || a.includes('R')));
        const target = args.find((a) => !a.startsWith('-'));
        if (!target) return bad('missing operand');
        const r = await this.host.rm(resolvePath(target, cwd), recursive);
        if (r.exitCode !== 0) return bad(r.stderr || 'cannot remove');
        return { stdout: '', stderr: '', exitCode: 0, wrote: true };
      }
      case 'cp': {
        const recursive = args.some((a) => a.startsWith('-') && a.includes('r'));
        const rest = args.filter((a) => !a.startsWith('-'));
        if (rest.length < 2) return bad('missing operand');
        const r = await this.host.cp(resolvePath(rest[0], cwd), resolvePath(rest[1], cwd), recursive);
        if (r.exitCode !== 0) return bad(r.stderr || 'cannot copy');
        return { stdout: '', stderr: '', exitCode: 0, wrote: true };
      }
      case 'mv': {
        if (args.length < 2) return bad('missing operand');
        const from = resolvePath(args[0], cwd);
        const to = resolvePath(args[1], cwd);
        const c = await this.host.cp(from, to, true);
        if (c.exitCode !== 0) return bad(c.stderr || 'cannot move');
        const r = await this.host.rm(from, true);
        if (r.exitCode !== 0) return bad(r.stderr || 'cannot remove source');
        return { stdout: '', stderr: '', exitCode: 0, wrote: true };
      }
      case 'stat': {
        if (!args.length) return bad('missing operand');
        const st = await this.host.stat(resolvePath(args[0], cwd));
        if (!st) return bad(`${args[0]}: no such file`);
        const kind = st.isDirectory ? 'directory' : 'regular file';
        return ok(`  File: ${args[0]}\n  Type: ${kind}\n  Size: ${st.size}\tMode: 0${(st.mode & 0o777).toString(8)}\n`);
      }
      case 'wc': {
        const text = args.length ? await this.safeRead(resolvePath(args[0], cwd)) : stdin;
        return ok(`${text.split('\n').length - 1} ${text.split(/\s+/).filter(Boolean).length} ${text.length}\n`);
      }
      case 'head': case 'tail': {
        const nArg = args.find((a) => /^-?n?\d+$/.test(a));
        const n = nArg ? Number(nArg.replace(/\D/g, '')) : 10;
        const file = args.find((a) => !/^-?n?\d+$/.test(a));
        const text = file ? await this.safeRead(resolvePath(file, cwd)) : stdin;
        const lines = text.split('\n');
        const slice = name === 'head' ? lines.slice(0, n) : lines.slice(-n - 1, -1);
        return ok(slice.join('\n') + '\n');
      }
      case 'grep': {
        if (!args.length) return bad('missing pattern');
        const pat = args[0].replace(/^["']|["']$/g, '');
        const file = args[1];
        const text = file ? await this.safeRead(resolvePath(file, cwd)) : stdin;
        const hits = text.split('\n').filter((l) => l.includes(pat));
        return { stdout: hits.length ? hits.join('\n') + '\n' : '', stderr: '', exitCode: hits.length ? 0 : 1, wrote: false };
      }
      case 'find': {
        const root = resolvePath(args.find((a) => !a.startsWith('-')) || '.', cwd);
        const nameIx = args.indexOf('-name');
        const pattern = nameIx >= 0 ? args[nameIx + 1] : null;
        const hits: string[] = [];
        const walk = async (dir: string) => {
          hits.push(dir);
          let entries: { name: string; isDirectory: boolean }[] = [];
          try { entries = await this.host.readdir(dir); } catch { return; }
          for (const e of entries) {
            const full = dir === '/' ? `/${e.name}` : `${dir}/${e.name}`;
            if (pattern && !e.name.includes(pattern.replace(/\*/g, ''))) continue;
            if (e.isDirectory) await walk(full);
            else hits.push(full);
          }
        };
        await walk(root);
        return ok(hits.join('\n') + '\n');
      }
      case 'df': {
        let bytes = 0;
        const walk = async (dir: string) => {
          const entries = await this.host.readdir(dir);
          for (const e of entries) {
            const full = dir === '/' ? `/${e.name}` : `${dir}/${e.name}`;
            if (e.isDirectory) await walk(full);
            else bytes += e.size;
          }
        };
        try { await walk('/'); } catch { /* procfs may refuse deep walks */ }
        const kb = Math.max(1, Math.ceil(bytes / 1024));
        return ok(`Filesystem     1K-blocks  Used Available Use% Mounted on\nramfs             262144  ${String(kb).padStart(4)}      ${262144 - kb}   ${Math.min(99, Math.ceil((kb / 262144) * 100))}% /\nproc                   0     0         0    - /proc\n`);
      }
      case 'free': {
        const mem = await this.safeRead('/proc/meminfo');
        if (!mem) return bad('/proc/meminfo unreadable');
        const grab = (k: string) => Number((mem.match(new RegExp(`${k}:\\s+(\\d+)`)) || [])[1] ?? 0);
        const total = grab('MemTotal'), avail = grab('MemAvailable');
        return ok(`              total        used        free      available\nMem:  ${String(total).padStart(11)} ${String(total - avail).padStart(11)} ${String(avail).padStart(11)} ${String(avail).padStart(13)}\nSwap:            0           0           0\n`);
      }
      case 'uname': {
        const v = this.host.getKernelVersion() || 'Linux';
        return ok(args.includes('-a')
          ? `${v} #1 SMP WebAssembly wasm32 GNU/Linux\n`
          : args.includes('-r') ? v + '\n' : 'Linux\n');
      }
      case 'mount': {
        let proc = '';
        try { proc = await this.host.readFile('/proc/mounts'); } catch { /* older kernels */ }
        return ok(proc || 'ramfs on / type ramfs (rw)\nproc on /proc type proc (rw)\nsysfs on /sys type sysfs (rw)\ndevtmpfs on /dev type devtmpfs (rw)\ntmpfs on /tmp type tmpfs (rw)\n');
      }
      case 'ps': {
        const ver = this.host.getKernelVersion();
        const rows = [
          '  PID TTY          TIME CMD',
          '    1 ?        00:00:00 init',
          '   42 pts/0    00:00:00 sh (js userland)',
          `   43 ?        00:00:00 lkl (${ver.split(' ')[2] || 'kernel'})`,
        ];
        const all = args.includes('-e') || args.includes('-A') || args.includes('aux');
        for (const p of this.programs?.processes() ?? []) {
          if (!all && p.state === 'exited') continue;
          const time = p.state === 'exited'
            ? `00:00:00 [${p.name}]`
            : String(Math.round((p.ms ?? 0) / 10)).padStart(8);
          rows.push(`${String(p.pid).padStart(6)} pts/0    ${time} ${p.cmd}`);
        }
        return ok(rows.join('\n') + '\n');
      }
      case 'which': {
        if (!args.length) return bad('missing operand');
        const target = args[0];
        if (BUILTINS.includes(target)) return ok(`${target}: built-in\n`);
        if (this.programs) {
          const found = await this.programs.resolve(target, this.state.env.PATH || '/usr/bin:/bin');
          if (found) return ok(found + '\n');
        }
        return { stdout: '', stderr: '', exitCode: 1, wrote: false };
      }
      case 'exit': {
        this.state.exited = true;
        const code = args.length && /^\d+$/.test(args[0]) ? Number(args[0]) : 0;
        return { stdout: '', stderr: '', exitCode: code, wrote: false };
      }
      case 'printf': {
        // Minimal printf: %s / %d / %% plus \n and \t escapes.
        const raw = args.shift() ?? '';
        const fmt = raw.replace(/\\n/g, '\n').replace(/\\t/g, '\t').replace(/\\\\/g, '\\');
        let out = '';
        let i = 0;
        for (const part of fmt.split(/(%[sd%])/)) {
          if (part === '%s') out += args[i++] ?? '';
          else if (part === '%d') out += String(Number(args[i++] ?? 0) | 0);
          else if (part === '%%') out += '%';
          else out += part;
        }
        return ok(out);
      }
      case 'epkg': {
        if (!this.epkg) return bad('no package manager attached to this shell');
        const sub = args[0] ?? 'list';
        const want = args[1] ?? '';
        if (sub === 'list') {
          const out = this.epkg.list();
          return ok(out.length
            ? out.map((p) => `${p.name}\t${p.version}\t${p.runtime}\t${p.bytes} B`).join('\n') + '\n'
            : 'no packages installed\n');
        }
        if (sub === 'search' || sub === 'available') {
          return ok(this.epkg.available(want)
            .map((p) => `${p.name}\t${p.version}\t${p.description ?? ''}`).join('\n') + '\n');
        }
        if (sub === 'install') {
          if (!want) return bad('usage: epkg install <name>');
          const lines: string[] = [];
          try {
            await this.epkg.install(want, (l) => lines.push(l));
            return ok(lines.join('\n') + '\n');
          } catch (e) {
            return bad((e as Error).message);
          }
        }
        if (sub === 'remove' || sub === 'rm') {
          if (!want) return bad('usage: epkg remove <name>');
          try {
            await this.epkg.remove(want);
            return ok(`removed ${want}\n`);
          } catch (e) {
            return bad((e as Error).message);
          }
        }
        if (sub === 'run' || sub === 'exec') {
          if (!want) return bad('usage: epkg run <name> [args...]');
          try {
            const r = await this.epkg.run(want, args.slice(2));
            return { stdout: r.stdout, stderr: r.stderr, exitCode: r.exitCode, wrote: false };
          } catch (e) {
            return bad((e as Error).message);
          }
        }
        return bad(`unknown subcommand: ${sub} (list|search|install|remove|run)`);
      }
      case 'clear': return ok('');
      default:
        break;   // not a built-in: fall through and try it as a program
    }

    // ── wasm-native process model ────────────────────────────────────
    // A non-builtin name is a *program*: resolve it on PATH, load the ELF /
    // wasm container and run it natively, with its syscalls hitting the guest
    // kernel. 127 is reserved for "no such program".
    if (this.programs) {
      const direct = resolvePath(name, cwd);
      const path = name.includes('/')
        ? ((await this.host.exists(direct)) ? direct : null)
        : await this.programs.resolve(name, this.state.env.PATH || '/usr/bin:/bin');
      if (!path) {
        return { stdout: '', stderr: `${name}: command not found (not built-in, not on PATH)\n`, exitCode: 127, wrote: false };
      }
      const r = await this.programs.run(path, [name, ...args], stdin, this.state.env);
      return { stdout: r.stdout, stderr: r.stderr, exitCode: r.exitCode, wrote: r.wrote };
    }
    return bad('command not found (see help)');
  }
}

function baseName(path: string): string {
  return path.slice(path.lastIndexOf('/') + 1) || '/';
}
