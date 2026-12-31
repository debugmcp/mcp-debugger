import { TERMINAL_SIGNAL_BACKSTOP_MS } from '../../dap-core/terminal-timeout.js';
import type { IdleExpiryRecord } from '../idle-policy.js';
import { classifyEnding, detachChannel, EndingEvidence } from './evidence.js';
import type { DisconnectAct } from '../../dap-core/types.js';

export function adapterExitNote(record?: EndingEvidence) {
  const first = record?.first;
  if (first?.kind === 'adapter-exit' && first.expected && !record?.firstExit && typeof first.code === 'number') {
    return `The debug adapter exited with ${first.code}. The program's own exit was not observed.`;
  }
}

export function diagnosticNote({ diagnosticExit, late }: Verdict) {
  if (diagnosticExit === undefined) return;
  return late === 'received-after-loss'
    ? `The server received the exit report after detecting the loss (code ${diagnosticExit}).`
    : `Exit code ${diagnosticExit} was reported after the ${late === 'after-loss' ? 'loss' : 'failure'}.`;
}

export function programExit(code: number) {
  return code === 0 ? 'The program ran to completion (exit code 0)' : `The program exited with code ${code}`;
}

const RELEASE_UNCONFIRMED_CONSEQUENCE =
  'if the adapter belongs to the target (it was listening before this session attached), the target\'s debug port ' +
  'may have closed with it. Whether the process is still running is not known';

export const detachCompleted = 'Detach operation completed';
export const inactiveDetach = 'No active debug session to detach from';
// Transport, adapter and cleanup errors are untrusted text. Keep the
// diagnostic for each failed act separate from the public sentences.
function addDetail(fields: { detail?: string }, raw?: string) {
  if (!raw) return;
  const value = raw.slice(0, 200);
  if (!fields.detail) fields.detail = value;
  else if (!fields.detail.split('\n').includes(value)) fields.detail += '\n' + value;
}

export function failedDetach(reason: string): EndingFields {
  return { message: 'Failed to detach.', detail: reason.slice(0, 200) };
}

function confirmation(via?: string) {
  return 'The debug adapter confirmed the detach' + (via === 'response' ? ' in its response'
    : via === 'terminated' ? ' by ending the session (terminated)' : '');
}

function childStopWarning(confirmed: boolean) {
  return confirmed ? 'Stopping the child connection failed after the detach was confirmed.'
    : 'Release not confirmed: stopping the child connection failed.';
}

// stopView records a thrown child stop without a write result, with the bounded error text.
function failedChildStop(act: EndingEvidence['acts'][number]) {
  return act.kind === 'detach' && act.connection === 'child' && act.outcome === 'unknown' &&
    act.written === undefined && act.message !== undefined;
}

export function releasedChildren(count: number) {
  return count === 1 ? '1 child process was released and is not followed by the debugger'
    : `${count} child processes were released and are not followed by the debugger`;
}

export const endingMessages = {
  childDetached: (via: string) => `${confirmation(via)}. The debugger no longer follows the child.`,
  detachReleased: (via?: string) =>
    `${confirmation(via)}; the server did not ask it to end the process.`,
  detachProgramEnded: () => 'The debug adapter reported that the program exited.',
  detachUnconfirmed: (reason: string, look?: string) =>
    `Detached, but the debug adapter did not confirm the release (${reason}). The debugger was stopped anyway, ` +
    `and its connection to the adapter was closed: ${RELEASE_UNCONFIRMED_CONSEQUENCE}${look ? `: ${look}` : ''}`,

  closeReleaseUnconfirmed: (reason: string, stopFailed?: string) =>
    `The debug adapter did not confirm that it released the process (${reason}). ` +
    (stopFailed === undefined
      ? `The connection to the adapter was closed: ${RELEASE_UNCONFIRMED_CONSEQUENCE}`
      : `Stopping the debugger failed, so whether its connection to the adapter was closed, ` +
        `and with it a debug port that belongs to the target, is not known. Whether the process is still running is not known`),

  closeStopFailed: () =>
    `Stopping the debugger failed: the session was removed all the same, and whether its ` +
    `connection to the adapter was closed is not known`,

  detachJoinedClose: (fate: string) =>
    `${sentence(fate)} The release was the one the close_debug_session already in progress sent; that close also removed the session`,
};

function joinHandshakeDetail(note?: string, diagnosis?: string): string | undefined {
  if (!note) return diagnosis;
  if (!diagnosis || note.includes(diagnosis)) return note;
  // A refused request is already quoted in the initialization error. Keep
  // its command or endpoint and stderr without repeating the refusal.
  const detail = diagnosis.replace(/^Critical initialization error: /, '');
  if (detail.startsWith(note)) {
    // The error carrier has the full refusal. Append only the diagnostic
    // suffix so the wait respects the same 200-character limit as the latch.
    const suffix = detail.slice(note.length);
    // The worker appends its bracketed diagnosis after the entire refusal.
    // Earlier markers (including a quoted stderr label) can be peer text.
    const index = Math.max(suffix.lastIndexOf(' [Adapter command:'), suffix.lastIndexOf(' [Executable:'),
      suffix.lastIndexOf(' [direct connect to '));
    return index < 0 ? note : note + suffix.slice(index);
  }
  return note + ' ' + diagnosis.replace(note, '').trim();
}

function handshakeNote(ending: Verdict): string | undefined {
  const { first, context } = ending;
  if (first?.kind === 'start-refused') return first.message;
  if (context.start !== 'pending' && context.start !== 'not-sent') return;
  const action = context.borrowed ? 'attach' : 'launch';
  switch (first?.kind) {
    case 'terminated': return `The ${action} did not complete: the debug adapter ended the session during the handshake.`;
    case 'connection-closed': return 'The connection closed during the handshake.';
    case 'adapter-exit': return 'The debug adapter exited during the handshake.';
    case 'worker-exit': return 'The server helper process exited during the handshake.';
  }
}

type Verdict = ReturnType<typeof classifyEnding>;
export interface EndingFields {
  message: string;
  released?: true;
  processEnded?: true;
  exitCode?: number;
  connectionClosedBy?: 'adapter' | 'server';
  warning?: string;
  detail?: string;
}

interface Request {
  tool: 'wait' | 'list' | 'close' | 'detach' | 'restart' | 'summary' | 'step';
  borrowed?: boolean;
  terminate?: boolean;
  diagnosis?: string;
  restartFailure?: { message: string; refused: boolean; missing: boolean };
  stopFailed?: string;
  detachFailure?: string;
  inactive?: boolean;
  resumeFailure?: { error?: string; reason?: string };
  separateTerminate?: boolean;
  tree?: boolean;
  fallback?: { released?: boolean; processEnded?: boolean; unconfirmed?: string };
}

function releaseReason(raw: string, fields: { detail?: string }) {
  if (/^no answer within \d+ ms$/.test(raw) || ['no answer', 'the debug target was lost',
    'the debug adapter did not answer the detach', 'the debug adapter reported nothing about the detach'].includes(raw)) return raw;
  addDetail(fields, raw);
  return 'the server did not receive a detach confirmation';
}

function reason(act: DisconnectAct, fields: EndingFields, cancellation?: string) {
  if (act.synthetic || act.outcome === 'synthetic') return 'no adapter answered (the debug target was lost)';
  if (act.outcome === 'refused') {
    addDetail(fields, act.message);
    return 'the debug adapter refused the request';
  }
  if (act.closedBy === 'worker' && act.message === 'we closed during worker shutdown') return 'no answer (the server closed the connection during shutdown)';
  if (act.closedBy === 'worker') return act.message === 'we closed after waiting for the disconnect response'
    ? `no answer within ${TERMINAL_SIGNAL_BACKSTOP_MS / 1000} s (the server closed the connection)` : 'no answer (the server closed the connection)';
  if (act.closedBy === 'adapter') return 'no answer (the adapter closed the connection)';
  if (act.connection === 'child' && act.outcome === 'unknown') {
    if (act.written === false) return act.kind === 'detach' ? 'no detach was sent' : 'no termination request was sent';
    if (act.message) {
      addDetail(fields, act.message);
      return 'stopping the child connection failed';
    }
  }
  if (act.outcome === 'sent' || act.outcome === 'unknown') {
    if (cancellation) return 'the server cancelled the wait during shutdown';
    return act.kind === 'detach' ? 'the server did not record a reply to the detach request'
      : 'the server did not record a reply to the termination request';
  }
  if (act.outcome === 'tracker' || act.outcome === 'socket' || /timed out/i.test(act.message ?? '')) {
    addDetail(fields, act.message);
    return 'the debug adapter did not answer in time';
  }
  const raw = act.writeError ?? act.message;
  if (!raw) return 'no answer';
  if (['the debug adapter had ended the session', 'no proxy for this run', 'no proxy'].includes(raw)) return raw;
  addDetail(fields, raw);
  return act.written === false ? 'the connection was unavailable' : 'the server did not receive a reply';
}

function unconfirmedRelease(act: DisconnectAct, why: string) {
  const opening = act.written === false ? 'No detach was sent'
    : act.closedBy === 'adapter' && !act.synthetic && act.outcome === 'no-answer'
      ? 'The debug adapter did not confirm the release' : 'Release not confirmed';
  return `${opening}: ${sentence(why)} ${RELEASE_UNCONFIRMED_CONSEQUENCE.replace(/^if/, 'If')}.`;
}

const steps: Record<string, string> = {
  next: 'step over', stepIn: 'step into', stepOut: 'step out', stepBack: 'step back'
};

function sentence(s: string) {
  return /[.!?]$/.test(s) ? s : s + '.';
}

const terminationRequest = 'The server requested termination';
const unknownCause = 'Whether the program exited because of this request or on its own was not observed.';

export function composeEnding(v: Verdict, request: Request): EndingFields {
  const { first, acts, exitCode } = v;
  const { tool, fallback } = request;
  const closing = tool === 'close' || tool === 'detach' || tool === 'restart';
  const borrowed = v.context.borrowed ?? request.borrowed;
  const parts: string[] = [];
  const warnings: string[] = [];
  const fields: EndingFields = { message: '' };
  const { stopFailed } = request;
  addDetail(fields, stopFailed);
  const disconnects = acts.filter((a): a is DisconnectAct => a.kind === 'detach' || a.kind === 'terminate-disconnect');
  const final = disconnects.filter(a => a.outcome !== 'sent');
  const attempts = final.length ? final : disconnects.slice(-1);
  const hasTermination = attempts.some(act => act.kind === 'terminate-disconnect' && act.written) ||
    acts.some(act => act.kind === 'terminate' && act.outcome !== 'not-sent');
  const ended = v.processEnded || (!v.firstExit && fallback?.processEnded);
  const bothFacts = v.reportTermination;
  function terminationReply(reply: string) {
    if (!bothFacts) parts.push(terminationRequest);
    parts.push(reply);
    if (!ended) parts.push("The program's exit was not observed");
  }
  const alreadyExited = v.processEnded && !bothFacts && (!borrowed || v.terminating);
  const adapterClosed = attempts.some(a => a.kind === 'terminate-disconnect' && a.written && a.closedBy === 'adapter');
  if (ended) fields.processEnded = true;
  if (bothFacts) parts.push(terminationRequest);
  if (exitCode !== undefined) {
    fields.exitCode = exitCode;
    const exit = bothFacts || borrowed ? `The program exited with code ${exitCode}` : programExit(exitCode);
    parts.push(exit + (!bothFacts && request.restartFailure ? ' during the restart' : ''));
  } else if (ended) {
    parts.push(borrowed || fallback?.processEnded ? endingMessages.detachProgramEnded() : 'The program ended without reporting an exit code');
  } else if (v.phase === 'failed' && !(adapterClosed && first?.kind === 'connection-closed')) {
    // Preserve structured launch/attach diagnostics. Runtime exceptions are
    // arbitrary strings, even when also saved as the session diagnosis.
    const runtimeError = first?.kind === 'error' && v.context.start !== 'pending' && v.context.start !== 'not-sent';
    if (runtimeError) addDetail(fields, request.diagnosis ?? first.message);
    const note = runtimeError ? undefined : joinHandshakeDetail(handshakeNote(v),
      request.diagnosis ?? (first?.kind === 'error' ? first.message : undefined));
    if (note && handshakeNote(v) && tool === 'wait') return { message: note };
    if (note) parts.push(note);
    else if (!(runtimeError && adapterClosed && closing)) parts.push("Debugging ended; the process's fate was not observed");
    const diagnostic = diagnosticNote(v);
    if (diagnostic && !note?.includes(diagnostic)) parts.push(diagnostic);
  }
  for (const code of v.laterCodes) if (code !== undefined) parts.push(`A second exit event reported code ${code}`);

  if (request.restartFailure) {
    const { message, refused, missing } = request.restartFailure;
    addDetail(fields, message);
    const reply = refused ? 'The adapter refused the restart request.'
      : /DAP client disconnected|connection closed/i.test(message) ? 'The restart request got no answer (the connection closed)'
      : missing ? 'The adapter did not answer the restart request' : 'The restart request failed';
    fields.message = bothFacts ? sentence(parts.join('. ')) + ' ' + sentence(reply) + ' ' + unknownCause
      : parts.length ? sentence(parts.join('. ') + '; ' + reply[0].toLowerCase() + reply.slice(1)) : reply;
    return fields;
  }

  // A recorded acknowledgement survives a later failure in local cleanup.
  const childStopFailed = !v.firstExit && attempts.some(failedChildStop);
  const confirmedBeforeFailure = childStopFailed && attempts.some(act => detachChannel(act));
  for (const act of attempts) {
    if (failedChildStop(act)) {
      if (v.firstExit) continue;
      addDetail(fields, act.message);
      const warning = childStopWarning(confirmedBeforeFailure);
      if (!confirmedBeforeFailure) parts.push(warning);
      warnings.push(warning);
      continue;
    }
    if (act.closedBy) fields.connectionClosedBy = act.closedBy === 'worker' ? 'server' : 'adapter';
    // A shutdown disconnect written after the natural end isn't the
    // acknowledgement of a detach requested by the caller.
    if (act.beforeWrite && act.kind === 'detach' && act.written && !disconnects.some(a => a.outcome === 'sent')) continue;
    if (act.kind === 'terminate-disconnect' && (alreadyExited || act.beforeWrite === 'terminated' || act.beforeWrite === 'exited')) continue;
    const answered = act.outcome === 'answered' && !act.synthetic &&
      (act.kind !== 'detach' || act.connection !== 'child' || !!detachChannel(act));
    const why = answered ? '' : reason(act, fields, v.disconnectCancellation);
    if (act.kind === 'detach') {
      if (act.connection === 'child' && v.firstExit) continue;
      const channel = detachChannel(act);
      if (channel) {
        if (!ended && !v.firstExit) fields.released = true;
        parts.push(hasTermination || confirmedBeforeFailure ? confirmation(channel)
          : act.connection === 'child' ? endingMessages.childDetached(channel) : endingMessages.detachReleased(channel));
      } else {
        const timedOut = fallback?.unconfirmed?.startsWith('no answer within ') && act.outcome === 'no-answer'
          ? fallback.unconfirmed : undefined;
        const detail = timedOut ? tool === 'detach' ? endingMessages.detachUnconfirmed(timedOut)
          : endingMessages.closeReleaseUnconfirmed(timedOut, stopFailed)
          : act.connection === 'child' ? `Release not confirmed: ${sentence(why)}` : unconfirmedRelease(act, why);
        parts.push(detail);
        warnings.push(detail);
      }
    } else if (bothFacts || closing) {
      if (act.connection === 'child' && why && !ended) {
        const warning = `Termination not confirmed: ${sentence(why)}`;
        parts.push(warning);
        warnings.push(warning);
        continue;
      }
      if (act.written === false && act.outcome === 'unknown' && act.connection === 'child') parts.push('No termination request was sent');
      else if (act.written === false) parts.push(bothFacts ? `The server could not send the request: ${why}` : `No termination request was sent: ${why}`);
      else if (!act.written && !bothFacts && act.outcome !== 'refused') parts.push(`Termination request: ${why}`);
      else terminationReply(why ? why.replace(/^./, initial => initial.toUpperCase()) : 'The debug adapter answered the request');
    }
    if (act.motion && Object.hasOwn(steps, act.motion)) {
      parts.push(`A ${steps[act.motion]} was still pending. ` + (act.motionAnswered
        ? 'The adapter answered but did not report a pause' : 'The adapter had not answered'));
    }
  }
  for (const act of acts) {
    if (act.kind === 'resume') {
      const detail = act.outcome === 'answered' ? 'The server resumed the paused program before detaching'
        : act.outcome === 'refused' ? 'The adapter refused to resume the paused program before detach'
        : 'The adapter did not answer the request to resume the paused program before detach in time';
      if (act.outcome !== 'answered') addDetail(fields, act.message);
      parts.push(detail);
      if (act.outcome !== 'answered') warnings.push(sentence(detail));
    }
    if (act.kind === 'terminate' && !alreadyExited) {
      if (act.outcome !== 'answered') addDetail(fields, act.message);
      if (attempts.length) {
        parts.push(act.outcome === 'answered' ? 'The adapter answered the separate DAP terminate request'
          : act.outcome === 'refused' ? 'The adapter refused the separate DAP terminate request'
          : act.outcome === 'not-sent' ? 'The server could not send the separate DAP terminate request'
          : 'The server received no reply to the separate DAP terminate request');
        continue;
      }
      switch (act.outcome) {
        case 'answered':
          terminationReply('The debug adapter answered the request');
          break;
        case 'refused': terminationReply('The debug adapter refused the request'); break;
        case 'not-sent':
          parts.push('The server could not send the termination request');
          break;
        case 'unknown': break;
        case 'synthetic': terminationReply('No adapter answered (the debug target was lost)'); break;
        default: terminationReply('The debug adapter did not answer the termination request in time');
      }
    }
  }
  if (request.tree && acts.some(a => a.kind === 'tree-shutdown')) parts.push('The server requested shutdown of the adapter process tree');
  if (bothFacts) parts.push(unknownCause);
  if (!parts.length && !first && !acts.some(a => a.kind === 'kill') && (request.separateTerminate || acts.some(a => a.kind === 'terminate' && a.outcome === 'unknown'))) {
    parts.push("The server did not record the adapter's reply");
  }
  if (!attempts.length && !v.firstExit && !ended) {
    if (v.channel) {
      fields.released = true;
      parts.push(endingMessages.detachReleased(v.channel));
    } else if (fallback?.released) {
      fields.released = true;
      parts.push(endingMessages.detachReleased());
    } else if (fallback?.unconfirmed) {
      const why = releaseReason(fallback.unconfirmed, fields);
      const warning = tool === 'detach' ? endingMessages.detachUnconfirmed(why)
        : endingMessages.closeReleaseUnconfirmed(why, stopFailed);
      warnings.push(warning);
      parts.push(warning);
    } else if (request.terminate && !first && !parts.length) parts.push('The server did not record whether the adapter answered the termination request');
  }
  if (!parts.length) {
    if (first?.kind === 'terminated' && borrowed) parts.push('The debug adapter ended the session; whether the process still runs was not observed');
    else if (!borrowed && (first?.kind === 'terminated' || (!first && !closing && !acts.length))) parts.push('The program ended without reporting an exit code');
    else parts.push("Debugging ended; the process's fate was not observed");
  }
  for (const fact of [first, ...v.details]) {
    if (adapterClosed && fact?.kind === 'worker-exit' && fact.code === 0 && fact !== first) continue;
    if ((fact?.kind === 'adapter-exit' || fact?.kind === 'worker-exit') && typeof fact.code === 'number' &&
        (fact === first || v.phase === 'failed')) {
      parts.push(`The ${fact.kind === 'adapter-exit' ? 'debug adapter' : 'server helper process'} exited with ${fact.code}`);
    }
  }
  for (const act of acts) if (act.kind === 'kill') {
    const observed = [first, ...v.details].some(d => d?.kind === 'worker-exit');
    if (act.outcome === 'accepted') {
      parts.push(`The server requested a forced stop of the server helper process; its exit was ${observed ? '' : 'not '}observed`);
    } else {
      parts.push('The server could not force the server helper process to stop');
      addDetail(fields, act.message);
    }
  }
  if (stopFailed && !confirmedBeforeFailure && !warnings.some(w => w.includes('Stopping the debugger failed'))) warnings.push(endingMessages.closeStopFailed());
  if (request.inactive && (v.phase === 'failed' || request.terminate) && !fields.processEnded) {
    parts.push(request.terminate ? 'No termination request was sent: the session had ended' : 'No detach was sent: the session had ended');
  }
  if (request.inactive && !request.terminate && v.phase === 'ended' && first?.kind === 'terminated' && !ended && !fields.released) {
    parts.push('No detach was sent: the adapter had already ended the session');
  }
  if (request.resumeFailure && !acts.some(a => a.kind === 'resume')) {
    const { error, reason } = request.resumeFailure;
    addDetail(fields, error);
    warnings.push(`Could not resume the stopped target before detaching (${error ? 'resume failed' : 'no answer'}); ${reason ?? 'the adapter asked for that resume before detaching'}`);
  }
  if (request.detachFailure) {
    const failure = failedDetach(request.detachFailure);
    addDetail(fields, failure.detail);
    parts.push(failure.message);
  }
  // Keep the short ordinary child close. The acknowledgement belongs in
  // the record, and neither the request nor its reply establishes an exit.
  if (tool === 'close' && !first && !stopFailed && attempts.length === 1 &&
      attempts[0].connection === 'child' && attempts[0].kind === 'terminate-disconnect' &&
      attempts[0].outcome === 'answered' && !attempts[0].synthetic) return { message: '' };
  if (warnings.length) fields.warning = warnings.map((warning, i) => i < warnings.length - 1 ? sentence(warning) : warning).join(' ');
  fields.message = parts.map(p => warnings.includes(p) ? p : sentence(p)).join(' ');
  return fields;
}

export function endingFor(record: EndingEvidence | undefined, request: Request, legacyCode?: number) {
  const evidence = record ?? new EndingEvidence();
  if (!record && legacyCode !== undefined) evidence.observe({ kind: 'exited', code: legacyCode });
  return composeEnding(classifyEnding(evidence), request);
}

type Close = Pick<import('../session-manager-core.js').CloseSessionOutcome,
  'closed' | 'endingAnswer' | 'stopFailed' | 'releaseUnconfirmed' | 'released' | 'processEnded'>;

export function closeAnswer(id: string, outcome: Close) {
  const { closed, endingAnswer, releaseUnconfirmed } = outcome;
  const message = closed ? `Closed debug session: ${id}` : `Failed to close debug session: ${id}`;
  const extra: { detail?: string } = {};
  const { stopFailed } = outcome;
  addDetail(extra, stopFailed);
  const warning = endingAnswer?.warning ?? (releaseUnconfirmed !== undefined
    ? endingMessages.closeReleaseUnconfirmed(releaseReason(releaseUnconfirmed, extra), stopFailed)
    : stopFailed !== undefined ? endingMessages.closeStopFailed() : undefined);
  return {
    success: closed && stopFailed === undefined,
    ...extra,
    ...endingAnswer,
    message: endingAnswer?.message ? `${message}. ${endingAnswer.message}` : message,
    ...(outcome.processEnded ? { processEnded: true } : {}),
    ...(outcome.released ? { released: true } : {}),
    ...(warning ? { warning } : {})
  };
}

export function joinedDetach(closed: Close): EndingFields | undefined {
  if (!closed.closed) return;
  const answer = closed.endingAnswer ?? (closed.released ? { message: endingMessages.detachReleased(), released: true as const }
    : closed.processEnded ? { message: endingMessages.detachProgramEnded(), processEnded: true as const }
    : undefined);
  if (answer) return { ...answer, message: endingMessages.detachJoinedClose(answer.message) };
  if (closed.releaseUnconfirmed !== undefined) {
    const extra: { detail?: string } = {};
    const why = releaseReason(closed.releaseUnconfirmed, extra);
    addDetail(extra, closed.stopFailed);
    const warning = endingMessages.detachJoinedClose(endingMessages.closeReleaseUnconfirmed(why, closed.stopFailed));
    return { message: warning, warning, ...extra };
  }
}

export function listedEnding(record: EndingEvidence, diagnosis?: string, explanation?: { note?: string; data?: Record<string, unknown> }) {
  // endNote is reserved for adapter explanations and loss diagnostics.
  // An ordinary ending is not a loss, even when its message names a disconnect.
  const answer = endingFor(record, { tool: 'list', diagnosis: diagnosis ?? explanation?.note });
  const failure = record.firstExit ? undefined : record.acts.find(failedChildStop);
  const note = [explanation?.note, failure && childStopWarning(!!answer.released), failure?.message].filter(Boolean).join(' ');
  return { note, data: { ...explanation?.data, ...answer } };
}

const UNCONFIRMED_RELEASE =
  'The debug adapter did not confirm that it released the process it was attached to, so whether that process is still running is not known';

const OUTCOME_SENTENCE: Record<IdleExpiryRecord['outcome'], string> = {
  ended: 'The server ended debugging for this session.',
  released: 'The adapter confirmed the detach for this session.',
  closed: 'This session had no running program by then.',
  unconfirmed: `${UNCONFIRMED_RELEASE}; the connection to the adapter was closed, and if the adapter belonged to the target (it was listening before the session attached), the target's debug port may have closed with it.`
};

/** The outcome sentence, said of what the close observed (issue #1325). */
export function outcomeSentence(record: IdleExpiryRecord): string {
  if (record.reason) return record.reason;
  if (record.outcome === 'unconfirmed' && record.stopFailed !== undefined) {
    return `${UNCONFIRMED_RELEASE}; stopping the debugger failed, so whether the connection ` +
      'to the adapter was closed, and with it a debug port that belonged to the target, is not known either.';
  }
  return OUTCOME_SENTENCE[record.outcome];
}

export function withChildWarnings(own: EndingFields, children: Map<string, EndingFields>): EndingFields;
export function withChildWarnings(own: EndingFields | undefined, children: Map<string, EndingFields>): EndingFields | undefined;
export function withChildWarnings(own: EndingFields | undefined, children: Map<string, EndingFields>) {
  let result = own;
  for (const [id, answer] of children) {
    if (!answer.warning) continue;
    const note = `Child session ${id}. ${answer.warning}`;
    result = { message: '', ...result, warning: result?.warning ? `${sentence(result.warning)} ${note}` : note };
    addDetail(result, answer.detail);
  }
  return result;
}

export function stepEnding(record?: EndingEvidence, code?: number, borrowed?: boolean, prefix?: string): EndingFields {
  const answer = endingFor(record?.first || code === undefined ? record : undefined, { tool: 'step', borrowed }, code);
  if (answer.processEnded) {
    // When a step landed, keep the existing stack-read explanation for a non-zero exit.
    if (prefix && !borrowed && answer.exitCode && (!record || !classifyEnding(record).reportTermination)) return { ...answer, message: prefix };
    return { ...answer, message: `${prefix ? sentence(prefix) : 'The step did not pause.'} ${answer.message}` };
  }
  const message = prefix ?? 'The step did not pause: the session ended.';
  const note = adapterExitNote(record);
  return { message: note ? `${message} ${note}` : message };
}

export function stepReadEnded(successMessage: string) {
  return `${successMessage.replace(/\.$/, '')}; the session ended before the stack could be read`;
}

export function idleLogOutcome(outcome: IdleExpiryRecord['outcome']) {
  return {
    ended: 'debugging ended',
    released: 'the adapter acknowledged the detach',
    closed: 'it had no running program',
    unconfirmed: 'the debug adapter did not confirm that it released its target'
  }[outcome];
}
