// Minimal Node.js declarations so `tsc --noEmit` works cleanly without installing @types/node.
declare module 'node:child_process' {
  export interface ExecFileOptions {
    cwd?: string
    timeout?: number
    maxBuffer?: number
    env?: Record<string, string | undefined>
  }
  export interface SpawnOptions {
    cwd?: string
    env?: Record<string, string | undefined>
    stdio?: unknown
  }
  export interface ChildProcessLike {
    stdout: {
      setEncoding(encoding: 'utf8'): void
      on(event: 'data', listener: (chunk: string) => void): void
    }
    stderr: {
      setEncoding(encoding: 'utf8'): void
      on(event: 'data', listener: (chunk: string) => void): void
    }
    stdin: {
      write(data: string): boolean
      end(data?: string): void
    }
    on(event: 'error', listener: (err: Error) => void): void
    on(event: 'close', listener: (code: number | null) => void): void
    kill(signal?: string): boolean
  }
  export function execFile(
    file: string,
    args: readonly string[],
    options: ExecFileOptions,
    callback: (error: Error | null, stdout: string, stderr: string) => void
  ): unknown
  export function spawn(
    command: string,
    args?: readonly string[],
    options?: SpawnOptions
  ): ChildProcessLike
}

declare module 'node:fs' {
  export function existsSync(path: string): boolean
  export function statSync(path: string): { isFile(): boolean; isDirectory(): boolean; mtimeMs: number; size: number }
  export function readFileSync(path: string, encoding: 'utf8'): string
  export function readFileSync(path: string): unknown
  export function writeFileSync(path: string, data: string, encoding?: 'utf8'): void
  export function appendFileSync(path: string, data: string, encoding?: 'utf8'): void
  export function mkdirSync(path: string, options?: { recursive?: boolean }): string | undefined
  export function mkdtempSync(prefix: string): string
  export function readdirSync(path: string): string[]
  export function rmSync(path: string, options?: { recursive?: boolean; force?: boolean }): void
}

declare module 'node:os' {
  export function tmpdir(): string
  export function homedir(): string
}

declare module 'node:path' {
  const path: {
    delimiter: string
    join(...paths: string[]): string
    resolve(...paths: string[]): string
    dirname(p: string): string
  }
  export default path
}

declare module 'node:url' {
  export function fileURLToPath(url: string | URL): string
  export function pathToFileURL(path: string): URL
}

declare module 'node:crypto' {
  export interface Hash {
    update(data: unknown): Hash
    digest(encoding: 'hex'): string
  }
  export function createHash(algorithm: string): Hash
}

declare const process: {
  platform: string
  env: Record<string, string | undefined>
  resourcesPath?: string
}

// Node's global `Buffer` (only the UTF-8 byte measurement used by the storage byte-budget guard).
declare const Buffer: {
  byteLength(text: string, encoding: 'utf8'): number
}
