import { stopOrder } from '../../../src/proxy/stop-order.js';
import type { DapRequestOptions, IProxyManager } from '../../../src/proxy/proxy-manager.js';

export function numberStop(view: object, stop: object) {
  stopOrder(view).recordStop(stop);
}

// Partial doubles often replace the entire transport with a vi.fn(). Model
// the parent response boundary there, preserving the spy and its call log.
export function accepting<T extends (...args: any[]) => any>(view: object, send: T): T {
  return new Proxy(send, {
    apply(target, self, args) {
      const read = (args[2] as DapRequestOptions | undefined)?.boundRead;
      if (['next', 'stepIn', 'stepOut'].includes(args[0])) {
        stopOrder(view).dispatch(args[0], args[1]?.threadId, false, args[2]?.stepOwner);
      }
      const response = Reflect.apply(target, self, args);
      if (!read) return response;
      return Promise.resolve(response).then(value => {
        if (value?.success !== false) read.onAccepted(view as IProxyManager, stopOrder(view).latestStopSeq);
        if (args[0] === 'stackTrace' && value?.success && !value.body) {
          return { ...value, body: { stackFrames: [] } };
        }
        return value ?? {};
      });
    }
  });
}

export function scriptedStops(session: any, view = session.proxyManager) {
  let record = session.lastStop;
  if (record) numberStop(view, record);
  Object.defineProperty(session, 'lastStop', {
    enumerable: true, configurable: true, get: () => record,
    set(value) {
      record = value;
      if (value) numberStop(view, value);
    }
  });
  if (view.sendDapRequest) view.sendDapRequest = accepting(view, view.sendDapRequest);
}
