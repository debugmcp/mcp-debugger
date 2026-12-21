/**
 * A run's check of its logpoint messages, on the stored records (issues
 * #1334, #1349). The verdict comes from the policy (`logpoints.validate` with
 * the run's checker); the record keeps the caller's `logMessage` and gains the
 * verdict and, for a checked repair only, the wire. Language-free: nothing
 * here reads a message.
 */
import type {
  AdapterPolicy,
  Breakpoint,
  FunctionBreakpoint,
  LogMessageChecker,
  LogMessageVerdict,
  LogpointGateContext
} from '@debugmcp/shared';
import { ErrorMessages } from '../../utils/error-messages.js';

/** A record's check as the answers list it. */
export interface LogpointCheckNote {
  breakpointId: string;
  file: string;
  line: number;
  logMessage: string;
  /** What the adapter received, when it is not `logMessage`. */
  logMessageSent?: string;
  status: Exclude<LogMessageVerdict['status'], 'refused'>;
  /** The policy's sentence: what was found, and on whose authority. */
  logMessageCheck: string;
}

/** A verdict asked in a run that ended before it came back: what the record keeps instead of nothing. */
export const RUN_CHANGED_VERDICT: LogMessageVerdict = Object.freeze({
  status: 'unchecked',
  note: 'Not checked (the run it was checked on ended while it was being checked); sent as written.'
});

/** Forget a previous run's check: no verdict, no wire (a launch, a restart, an attach, a child without its own check). */
export function clearLogMessageCheck(bp: Pick<Breakpoint, 'wireLogMessage' | 'logMessageVerdict'>): void {
  delete bp.wireLogMessage;
  delete bp.logMessageVerdict;
}

/** Store a verdict on a record: the wire only for a checked repair; nothing for `refused` or no verdict. */
export function applyLogMessageVerdict(bp: Breakpoint, verdict: LogMessageVerdict | undefined): void {
  clearLogMessageCheck(bp);
  if (verdict === undefined || verdict.status === 'refused') {
    return;
  }
  bp.logMessageVerdict = verdict;
  if (verdict.status === 'rewritten' && verdict.wire !== bp.logMessage) {
    bp.wireLogMessage = verdict.wire;
  }
}

/**
 * The policy's verdict on one message, never throwing: a policy that throws
 * or rejects gives `unchecked` with the cause, which sends the message as
 * written — a failure of the check is never a verdict on the message.
 */
export async function verdictFor(
  policy: Pick<AdapterPolicy, 'logpoints'> | undefined,
  logMessage: string,
  condition: string | undefined,
  checker: LogMessageChecker | undefined
): Promise<LogMessageVerdict | undefined> {
  if (!policy?.logpoints?.validate) {
    return undefined;
  }
  try {
    return await policy.logpoints.validate(logMessage, condition, checker);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    return { status: 'unchecked', note: `Not checked (the check failed: ${reason}); sent as written.` };
  }
}

/**
 * Check every logpoint among `records` through `checker`, concurrently, and
 * store what came back — unless the run ended meanwhile (`isCurrent`), or the
 * record left the store (`isStored`): a verdict never outlives its run.
 */
export async function checkLogpoints(
  policy: Pick<AdapterPolicy, 'logpoints'> | undefined,
  records: Breakpoint[],
  checker: LogMessageChecker | undefined,
  isCurrent: () => boolean,
  isStored: (bp: Breakpoint) => boolean
): Promise<string | undefined> {
  if (!policy?.logpoints?.validate) {
    return undefined;
  }
  const logpoints = records.filter((bp): bp is Breakpoint & { logMessage: string } => bp.logMessage !== undefined);
  const verdicts = await Promise.all(logpoints.map((bp) => verdictFor(policy, bp.logMessage, bp.condition, checker)));
  if (!isCurrent()) {
    // The run ended while it checked: its verdicts are not kept, and a record
    // the check had cleared says so rather than nothing. One that holds a
    // verdict already got it from a newer run's check, which stands.
    for (const bp of logpoints) {
      if (isStored(bp) && bp.logMessageVerdict === undefined) {
        applyLogMessageVerdict(bp, RUN_CHANGED_VERDICT);
      }
    }
    return undefined;
  }
  let firstRefusal: string | undefined;
  logpoints.forEach((bp, index) => {
    if (isStored(bp)) {
      const verdict = verdicts[index];
      applyLogMessageVerdict(bp, verdict);
      if (verdict?.status === 'refused' && firstRefusal === undefined) {
        firstRefusal = ErrorMessages.invalidStoredLogpointForRun(`${bp.file}:${bp.line}`, verdict.reason);
      }
    }
  });
  return firstRefusal;
}

/** The records whose check has something to say, for a launch, restart or attach answer. */
export function logpointCheckNotes(records: Iterable<Breakpoint>): LogpointCheckNote[] {
  const notes: LogpointCheckNote[] = [];
  for (const bp of records) {
    const verdict = bp.logMessageVerdict;
    if (bp.logMessage === undefined || verdict === undefined || verdict.status === 'refused' || verdict.note === undefined) {
      continue;
    }
    notes.push({
      breakpointId: bp.id,
      file: bp.file,
      line: bp.line,
      logMessage: bp.logMessage,
      ...(bp.wireLogMessage !== undefined && bp.wireLogMessage !== bp.logMessage ? { logMessageSent: bp.wireLogMessage } : {}),
      status: verdict.status,
      logMessageCheck: verdict.note
    });
  }
  return notes;
}

/** The answer field: present only when some logpoint's check has something to say. */
export function logpointChecksField(records: Iterable<Breakpoint>): { logMessageChecks?: LogpointCheckNote[] } {
  const notes = logpointCheckNotes(records);
  return notes.length > 0 ? { logMessageChecks: notes } : {};
}

/**
 * A stored breakpoint as an answer shows it (issues #1334, #1349): the
 * caller's `logMessage`, `logMessageSent` when the adapter received something
 * else, and the check's sentence when it has one. The record's own bookkeeping
 * (`wireLogMessage`, `logMessageVerdict`) is not part of the answer.
 */
export function publicBreakpoint(bp: Breakpoint): Omit<Breakpoint, 'wireLogMessage' | 'logMessageVerdict'> & {
  logMessageSent?: string;
  logMessageCheck?: string;
} {
  const { wireLogMessage, logMessageVerdict, ...rest } = bp;
  const note = logMessageVerdict !== undefined && logMessageVerdict.status !== 'refused' ? logMessageVerdict.note : undefined;
  return {
    ...rest,
    ...(wireLogMessage !== undefined && wireLogMessage !== bp.logMessage ? { logMessageSent: wireLogMessage } : {}),
    ...(note !== undefined ? { logMessageCheck: note } : {})
  };
}

/**
 * Re-validate stored line breakpoints (logpoints and conditions) and function
 * breakpoints once a launch or attach supplies the run configuration
 * (for example C/C++ `expressions`, issue #1358). Returns the first refusal
 * sentence, or `undefined` when every stored breakpoint is safe for this run.
 */
export function validateStoredBreakpointsForRun(
  policy: Pick<AdapterPolicy, 'logpoints'> | undefined,
  breakpoints: Iterable<Breakpoint>,
  functionBreakpoints: Iterable<FunctionBreakpoint>,
  gate: LogpointGateContext
): string | undefined {
  if (!policy?.logpoints) {
    return undefined;
  }
  for (const bp of breakpoints) {
    if (bp.logMessage !== undefined && policy.logpoints.validate) {
      const verdict = policy.logpoints.validate(bp.logMessage, bp.condition, undefined, gate);
      if (verdict instanceof Promise) {
        verdict.catch(() => undefined);
      } else if (verdict?.status === 'refused') {
        return ErrorMessages.invalidStoredLogpointForRun(`${bp.file}:${bp.line}`, verdict.reason);
      }
    } else if (bp.condition !== undefined && policy.logpoints.validateCondition) {
      const verdict = policy.logpoints.validateCondition(bp.condition, undefined, gate);
      if (verdict?.status === 'refused') {
        return ErrorMessages.invalidStoredConditionForRun(`${bp.file}:${bp.line}`, verdict.reason);
      }
    }
  }
  if (policy.logpoints.validateCondition) {
    for (const fbp of functionBreakpoints) {
      if (fbp.condition !== undefined) {
        const verdict = policy.logpoints.validateCondition(fbp.condition, undefined, gate);
        if (verdict?.status === 'refused') {
          return ErrorMessages.invalidStoredConditionForRun(`function '${fbp.functionName}'`, verdict.reason);
        }
      }
    }
  }
  return undefined;
}
