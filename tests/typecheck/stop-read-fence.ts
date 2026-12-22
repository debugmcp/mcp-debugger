import type { DebugSessionInfo } from '@debugmcp/shared';
import type { IProxyManager } from '../../src/proxy/proxy-manager.js';
import type { OperationsContext } from '../../src/session/operations-context.js';
import type { ListedSession, ManagedSession } from '../../src/session/session-store.js';
import type { WaitForStopResultData } from '../../src/session/session-manager-core.js';
import type { BoundStopReader, StopReadPort } from '../../src/session/inspection/bound-stop-reader.js';
import type { FrameAnchorResolver, StackTraceResult } from '../../src/session/inspection/frame-anchor-resolver.js';

// Both typecheck programs reject an unused expectation (TS2578).
export function stopReadFence(
  info: DebugSessionInfo, listing: ListedSession, live: ManagedSession, ctx: OperationsContext, resolver: FrameAnchorResolver,
  proxy: IProxyManager, reader: BoundStopReader, stack: StackTraceResult, wait: WaitForStopResultData
): void {
  // @ts-expect-error -- only the listing projects event history
  void info.lastStop;
  // @ts-expect-error -- a live session cannot substitute for a listing
  listing = live;
  // @ts-expect-error -- listing history cannot certify a stack
  stack.stopAtRead = listing.lastStop;
  // @ts-expect-error -- a stored record is not a published answer
  wait.lastStop = live.lastStop;
  // @ts-expect-error -- binding alone does not certify a stack
  stack.stopAtRead = reader.stop;
  // @ts-expect-error -- no independently bound stack on the operations port
  void ctx.getStackTrace;
  // @ts-expect-error -- a caller-owned stack must carry its reader
  ctx.getStackTraceDetailed(info.id, undefined, false, {});
  // @ts-expect-error -- only resolveDirect can bind its own reader
  resolver.resolve(info.id, undefined, false, {});
  // @ts-expect-error -- a raw transport plus a deferral callback cannot mint a port
  const forged: StopReadPort = Object.assign(proxy, { defer: reader.defer });
  void forged;
  // @ts-expect-error -- deferral must be required
  const missing: StopReadPort = {} as Omit<StopReadPort, 'defer'>;
  void missing;
  // @ts-expect-error -- evaluation is once-only
  reader.sendDapRequest('evaluate');
  // @ts-expect-error -- the reader cannot move the target
  reader.sendDapRequest('continue');
}
