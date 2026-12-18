/**
 * Logger utility for the Debug MCP Server.
 */
import * as winston from 'winston';
import type { Logger as WinstonLoggerType } from 'winston';
import path from 'path';
import fs from 'fs';
import { privateStatePath } from '@debugmcp/shared';
import { SafeFileTransport } from './safe-file-transport.js';
import { isContainerRuntime } from './container-path-utils.js';

/**
 * Logger configuration options.
 */
export interface LoggerOptions {
  /** The log level to use (error, warn, info, debug) */
  level?: string;
  /** Optional file path to log to */
  file?: string;
  /**
   * Register this logger for redirectProxyLoggers() (issue #519). Only
   * process-lifetime module loggers in the proxy layer set this; the proxy
   * worker (one process == one session) re-points them at the per-session
   * log file at init. Never set on per-session loggers — the registry holds
   * strong references for the life of the process.
   */
  redirectable?: boolean;
}

let defaultLogger: WinstonLoggerType | null = null;

/**
 * Default log files are per-process (issue #121): multiple server processes
 * sharing one rotating winston file is unsupported by winston and busy-spins
 * forever on Windows, where renaming a file another process holds open fails.
 * Container mode keeps the fixed `/app/logs/debug-mcp-server.log` name — a
 * container runs a single server process and log-collection tooling depends
 * on that exact path.
 */
const DEFAULT_LOG_BASENAME = `debug-mcp-server-${process.pid}.log`;

/** Matches per-pid default log files (including their rotated `<name>N.log` siblings). */
const PID_LOG_PATTERN = /^debug-mcp-server-(\d+)\.log$/;

/** Delete leftover per-pid logs from dead processes after this long. */
const STALE_LOG_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * One shared File transport per resolved log path. Several loggers are created
 * per process (CLI, DI container, module-level fallbacks); without sharing,
 * each would hold its own file handle and its own rotation byte-counter on the
 * same file — the cap is then never enforced correctly, and on Windows the
 * extra open handles make rotation renames fail (issue #121).
 * Note: winston supports attaching one transport to many loggers; per-logger
 * levels still filter before the transport. Nothing in src/ calls
 * logger.close(), which would close the shared transport for all loggers.
 */
const fileTransportCache = new Map<string, winston.transport>();

/**
 * Which shared file transport each logger attached, so per-session loggers
 * can be detached on DebugMcpServer.stop() without closing the transport for
 * everyone (issue #404). WeakMap: a discarded logger must not be retained here.
 */
const loggerFileTransports = new WeakMap<WinstonLoggerType, winston.transport>();

/**
 * Module loggers that opted in to per-session redirection via
 * `{ redirectable: true }` (issue #519). A plain strong Set is safe here
 * because only a fixed handful of module-level constants ever register —
 * never per-session loggers (see LoggerOptions.redirectable).
 */
const redirectableLoggers = new Set<WinstonLoggerType>();

let staleLogCleanupDone = false;

/** Sends a signal to a pid; injectable so tests never spy the global process.kill (issue #183). */
type SignalFn = (pid: number, signal: NodeJS.Signals | number) => void;

const defaultSignal: SignalFn = (pid, signal) => process.kill(pid, signal);

/**
 * Best-effort check whether a pid belongs to a live process.
 * EPERM means "alive but not ours" — treat as alive.
 */
function isProcessAlive(pid: number, signal: SignalFn = defaultSignal): boolean {
  try {
    signal(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/**
 * Delete per-pid default log files left behind by dead processes.
 *
 * Guard rails:
 * - Only files matching the per-pid naming pattern are considered; the legacy
 *   fixed `debug-mcp-server.log` and `proxy-<sessionId>.log` files are never touched.
 * - Files belonging to this process or any live pid are skipped, even when
 *   old: an idle-but-alive server can have a stale mtime, and on POSIX
 *   unlinking its open file would silently discard all future writes.
 * - Everything is best-effort; failures are ignored.
 */
export function cleanupStaleLogFiles(
  logDir: string,
  opts: { maxAgeMs?: number; now?: number; signal?: SignalFn } = {}
): void {
  const maxAgeMs = opts.maxAgeMs ?? STALE_LOG_MAX_AGE_MS;
  const now = opts.now ?? Date.now();
  const signal = opts.signal ?? defaultSignal;

  let entries: string[];
  try {
    entries = fs.readdirSync(logDir);
  } catch {
    return;
  }

  for (const name of entries) {
    const match = PID_LOG_PATTERN.exec(name);
    if (!match) {
      continue;
    }
    const pid = Number(match[1]);
    if (pid === process.pid || isProcessAlive(pid, signal)) {
      continue;
    }
    const fullPath = path.join(logDir, name);
    try {
      const stat = fs.statSync(fullPath);
      if (now - stat.mtimeMs >= maxAgeMs) {
        fs.unlinkSync(fullPath);
      }
    } catch {
      // Best-effort cleanup; never let it interfere with logger creation.
    }
  }
}

/**
 * Create a winston logger with the given namespace.
 * 
 * @param namespace - The logger namespace
 * @param options - Logger configuration options
 * @returns A configured winston logger instance
 */
export function createLogger(namespace: string, options: LoggerOptions = {}): WinstonLoggerType {
  // Check for global log level from environment or options
  const level = options.level || process.env.DEBUG_MCP_LOG_LEVEL || 'info';
  
  const transports: winston.transport[] = [];
  
  // When console output is silenced we MUST NOT write to stdout as it corrupts transports
  const isConsoleSilenced = process.env.CONSOLE_OUTPUT_SILENCED === '1';
  // The proxy worker's stdout is a pipe nobody reads by design: its protocol
  // rides IPC, and its per-session file transport is the log that matters
  // (issue #967; a full pipe once blocked the worker solid, #963). Its stderr
  // does have a reader, so the console.error fallbacks below stay.
  const isProxyWorker = process.env.DAP_PROXY_WORKER === 'true';

  if (!isConsoleSilenced && !isProxyWorker) {
    // Only add console transport when NOT silencing console output
    transports.push(
      new winston.transports.Console({
        format: winston.format.combine(
          winston.format.colorize(),
          winston.format.timestamp(),
          winston.format.printf(({ timestamp, level, message, ...rest }) => {
            return `${timestamp} [${level}] [${namespace}]: ${message} ${
              Object.keys(rest).length ? JSON.stringify(rest, null, 2) : ''
            }`;
          })
        )
      })
    );
  }
  
  // Default host log location: this account's private state directory, which
  // the per-session logs use too (normally <temp>/debug-mcp-server). The old
  // default was derived from the module location (<module>/../../logs), which
  // put logs inside the package tree - packages/logs/ from a source checkout's
  // bundle, and the consumer's node_modules for an installed CLI, where the
  // tree may even be read-only (issue #637). --log-file still overrides.
  // In container runtime, centralize logs under /app/logs for easier collection.
  // Single process per container, so the fixed (non-pid) name is safe there.
  const usingDefaultHostPath = !options.file && !isContainerRuntime();
  let logFilePath = options.file || (isContainerRuntime() ? '/app/logs/debug-mcp-server.log' : '');

  try {
    // The state directory is decided here, inside the guard: when none can be
    // had (an unwritable temp directory) the logger works without a file.
    logFilePath ||= path.join(privateStatePath(), DEFAULT_LOG_BASENAME);
    const logDir = path.dirname(logFilePath);
    if (!fs.existsSync(logDir)) {
      fs.mkdirSync(logDir, { recursive: true });
    }
  } catch (e) {
    // When console output is silenced we must not write to console as it corrupts transports
    if (!isConsoleSilenced) {
      console.error(`[Logger Init Error] Failed to ensure log directory for ${logFilePath}:`, e);
    }
  }

  if (usingDefaultHostPath && logFilePath && !staleLogCleanupDone) {
    staleLogCleanupDone = true;
    cleanupStaleLogFiles(path.dirname(logFilePath));
  }

  let attachedFileTransport: winston.transport | undefined;
  try {
    if (logFilePath) {
      const fileTransport = getOrCreateSharedFileTransport(logFilePath);
      transports.push(fileTransport);
      attachedFileTransport = fileTransport;
    }
  } catch (fileTransportError) {
    // When console output is silenced we must not write to console as it corrupts transports
    if (!isConsoleSilenced) {
      console.error(`[Logger Init Error] Failed to create file transport for ${logFilePath}:`, fileTransportError);
    }
  }

  const logger = winston.createLogger({
    level,
    transports,
    defaultMeta: { namespace },
    exitOnError: false
  });

  if (attachedFileTransport) {
    loggerFileTransports.set(logger, attachedFileTransport);
  }

  logger.on('error', (error: Error) => {
    // When console output is silenced we must not write to console as it corrupts transports
    if (!isConsoleSilenced) {
      console.error('[Winston Logger Internal Error] Failed to write to a transport:', error);
    }
  });

  // If this is the root logger, set it as the default
  if (namespace === 'debug-mcp') {
    defaultLogger = logger;
  }

  if (options.redirectable) {
    redirectableLoggers.add(logger);
  }

  return logger;
}

/**
 * Get (or create and cache) the shared file transport for a log path. One
 * transport per resolved path — see fileTransportCache above for why sharing
 * is mandatory. Throws when transport construction fails; createLogger wraps
 * this in its own error handling.
 */
function getOrCreateSharedFileTransport(logFilePath: string): winston.transport {
  const cacheKey = path.resolve(logFilePath);
  let fileTransport = fileTransportCache.get(cacheKey);
  if (!fileTransport) {
    fileTransport = new SafeFileTransport({
      filename: logFilePath,
      maxsize: 50 * 1024 * 1024,  // 50 MB per file
      maxFiles: 3,                 // Keep 3 rotated files (150 MB max)
      tailable: true,              // Newest logs always in base filename
      format: winston.format.combine(
        winston.format.timestamp(),
        winston.format.json()
      )
    });
    fileTransportCache.set(cacheKey, fileTransport);
  }
  return fileTransport;
}

/**
 * Point every redirectable module logger at a session log file and level
 * (issue #519). Called ONLY from the proxy worker's init — one worker process
 * serves one session, so cross-session mixing is impossible; the main server
 * process must never call this. Add-only: the per-pid default transport stays
 * attached (fallback for lines emitted before init), nothing is removed or
 * closed, so the unpipe-close hazard documented on detachSharedFileTransport
 * is never touched. loggerFileTransports intentionally keeps tracking only
 * the construction-time transport — detachSharedFileTransport is a
 * server-side API the worker never calls. Raising the level also raises
 * per-pid-file verbosity in this process; acceptable, it is capped and
 * rotated.
 *
 * @returns the number of loggers redirected (0 in processes where no module
 * logger opted in, or when the transport cannot be created).
 */
export function redirectProxyLoggers(options: { file: string; level?: string }): number {
  let transport: winston.transport;
  try {
    transport = getOrCreateSharedFileTransport(options.file);
  } catch {
    return 0;
  }
  let count = 0;
  for (const logger of redirectableLoggers) {
    if (!logger.transports.includes(transport)) {
      logger.add(transport);
    }
    if (options.level) {
      logger.level = options.level;
    }
    count++;
  }
  return count;
}

/**
 * Detach a logger from the shared file transport it attached in createLogger,
 * WITHOUT closing the transport for the other loggers still piping into it
 * (issue #404). This is the per-session disposal path for Streamable HTTP
 * mode, where every MCP session builds a DebugMcpServer whose logger would
 * otherwise stay piped into the process-lifetime shared transport forever.
 *
 * winston-transport registers `once('unpipe', src => { if (src ===
 * this.parent) { this.parent = null; this.close(); } })`, where `parent` is
 * the FIRST logger that piped the transport — so a plain logger.remove() from
 * that logger would close the shared file stream for everyone. The close is
 * neutralized by shadowing `close` with an own undefined property for the
 * duration of the remove (`if (this.close)` in the handler is then falsy),
 * and restored in finally. logger.close() remains forbidden as documented on
 * the transport cache above.
 */
/**
 * Attach the shared file transport for `file` to an existing logger
 * (add-only, idempotent, best-effort). Used by the HTTP CLI action (issue
 * #502): the CLI logger is created before options are parsed, so `--log-file`
 * never reached it — and with console silenced in http mode, operationally
 * important lines (e.g. the stale-session reaper's) were invisible in the
 * very file the operator asked for. Reuses the per-path transport cache, so
 * the CLI lines interleave with the DebugMcpServer's in one file.
 */
export function attachSharedFileTransport(logger: WinstonLoggerType, file: string): void {
  try {
    const transport = getOrCreateSharedFileTransport(file);
    if (!logger.transports.includes(transport)) {
      logger.add(transport);
    }
  } catch {
    // Best-effort: the default per-pid log still applies.
  }
}

export function detachSharedFileTransport(logger: WinstonLoggerType): void {
  const transport = loggerFileTransports.get(logger);
  if (!transport) {
    return;
  }
  loggerFileTransports.delete(logger);
  const t = transport as unknown as Record<string, unknown>;
  t.close = undefined;
  try {
    logger.remove(transport);
  } finally {
    delete t.close;
  }
}

/**
 * Get the default logger instance. If no root logger has been created, a fallback logger is created.
 * @returns The default logger instance.
 */
export function getLogger(): WinstonLoggerType {
  if (!defaultLogger) {
    defaultLogger = createLogger('debug-mcp:default-fallback', { level: 'info' });
    defaultLogger.warn('[Logger] getLogger() called before root logger was initialized. Using fallback logger.');
  }
  return defaultLogger;
}
