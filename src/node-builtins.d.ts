// Minimal Node built-in declarations so the plugin type-checks cleanly without node_modules.
declare class Buffer extends Uint8Array {
  static alloc(size: number): Buffer
  static concat(list: readonly Uint8Array[], totalLength?: number): Buffer
  static from(data: string, encoding?: 'utf8' | 'base64'): Buffer
  static from(data: Uint8Array): Buffer
  static byteLength(str: string, encoding?: 'utf8'): number
  subarray(start?: number, end?: number): Buffer
  toString(encoding?: 'utf8' | 'base64'): string
}

declare module 'node:http' {
  export interface IncomingHttpHeaders {
    [header: string]: string | string[] | undefined
  }
  export interface IncomingMessage {
    statusCode?: number
    statusMessage?: string
    headers: IncomingHttpHeaders
    on(event: 'data', listener: (chunk: Uint8Array) => void): this
    on(event: 'end', listener: () => void): this
    on(event: 'error', listener: (err: Error) => void): this
    destroy(error?: Error): this
  }
  export interface ClientRequest {
    on(event: 'error', listener: (err: Error) => void): this
    on(event: 'timeout', listener: () => void): this
    write(chunk: string | Uint8Array): boolean
    end(chunk?: string | Uint8Array): this
    destroy(error?: Error): this
  }
  export interface RequestOptions {
    method?: string
    headers?: Record<string, string | number>
    timeout?: number
    signal?: AbortSignal
  }
  export interface ServerResponse {
    writeHead(statusCode: number, headers?: Record<string, string | number>): this
    end(data?: string | Uint8Array): this
  }
  export interface Server {
    listen(port: number, host: string, cb: () => void): this
    address(): { port: number; address: string } | string | null
    close(cb?: (err?: Error) => void): this
    on(event: 'error', listener: (err: Error) => void): this
  }
  export function request(
    url: URL | string,
    options: RequestOptions,
    callback?: (res: IncomingMessage) => void
  ): ClientRequest
  export function createServer(
    listener: (
      req: IncomingMessage & { url?: string; method?: string },
      res: ServerResponse
    ) => void
  ): Server
}

declare module 'node:https' {
  import type { ClientRequest, IncomingMessage, RequestOptions } from 'node:http'
  export function request(
    url: URL | string,
    options: RequestOptions,
    callback?: (res: IncomingMessage) => void
  ): ClientRequest
}

declare module 'node:path' {
  export function basename(p: string, ext?: string): string
  export function dirname(p: string): string
  export function extname(p: string): string
  export function join(...paths: string[]): string
  export function resolve(...paths: string[]): string
  export function relative(from: string, to: string): string
  export function isAbsolute(p: string): boolean
  export const sep: string
}

declare module 'node:fs' {
  export interface Stats {
    size: number
    mtimeMs: number
    isFile(): boolean
    isDirectory(): boolean
  }
  export interface Dirent {
    name: string
    isFile(): boolean
    isDirectory(): boolean
    isSymbolicLink(): boolean
  }
  export interface FileHandle {
    stat(): Promise<Stats>
    read(
      buffer: Buffer,
      offset: number,
      length: number,
      position: number | null
    ): Promise<{ bytesRead: number; buffer: Buffer }>
    close(): Promise<void>
  }
  export const constants: {
    O_RDONLY: number
    O_NOFOLLOW?: number
  }
  export function existsSync(p: string): boolean
  export function statSync(p: string): Stats
  export function realpathSync(p: string): string
  export function readdirSync(p: string, options: { withFileTypes: true }): Dirent[]
  export function readdirSync(p: string): string[]
  export function readFileSync(p: string, encoding: 'utf8'): string
  export function mkdirSync(p: string, options?: { recursive?: boolean }): string | undefined
  export function writeFileSync(p: string, data: string | Uint8Array): void
  export function symlinkSync(target: string, path: string): void
  export function rmSync(p: string, options?: { recursive?: boolean; force?: boolean }): void
  export function mkdtempSync(prefix: string): string
  export namespace promises {
    export function open(p: string, flags: string | number): Promise<FileHandle>
    export function stat(p: string): Promise<Stats>
    export function realpath(p: string): Promise<string>
    export function readFile(p: string, encoding: 'utf8'): Promise<string>
  }
}

declare module 'node:crypto' {
  export interface Hash {
    update(data: string | Uint8Array): this
    digest(encoding: 'hex' | 'base64'): string
  }
  export function createHash(algorithm: string): Hash
}

declare module 'node:os' {
  export interface NetworkInterfaceInfo {
    address: string
    family: string | number
    internal: boolean
  }
  export function tmpdir(): string
  export function networkInterfaces(): Record<string, NetworkInterfaceInfo[] | undefined>
}

declare module 'node:child_process' {
  export interface ChildProcess {
    stdout?: { on(event: 'data', listener: (chunk: Uint8Array) => void): void } | null
    stderr?: { on(event: 'data', listener: (chunk: Uint8Array) => void): void } | null
    killed: boolean
    exitCode: number | null
    kill(signal?: string | number): boolean
    on(event: 'exit' | 'close', listener: (code: number | null) => void): this
    on(event: 'error', listener: (err: Error) => void): this
  }
  export function spawn(
    command: string,
    args?: readonly string[],
    options?: { cwd?: string; stdio?: 'pipe' | 'ignore' | Array<'pipe' | 'ignore'> }
  ): ChildProcess
}
