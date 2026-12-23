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

export const endingMessages = {
  inactive: 'No active debug session to detach from',
  detachFailed: (reason: string) => `Failed to detach: ${reason}`,
  detachReleased: (via?: string) =>
    `The debug adapter confirmed the detach${via ? ' by ' + via : ''}; the server did not ask it to end the process.`,
  detachProgramEnded: () => 'The debug adapter reported that the program exited.',
  detachUnconfirmed: (reason: string, look?: string) =>
    `Detached, but the debug adapter did not confirm the release (${reason}). The debugger was stopped anyway, ` +
    `and its connection to the adapter was closed: ${RELEASE_UNCONFIRMED_CONSEQUENCE}${look ? `: ${look}` : ''}`,

  closeReleaseUnconfirmed: (reason: string, stopFailed?: string) =>
    `The debug adapter did not confirm that it released the process (${reason}). ` +
    (stopFailed === undefined
      ? `The connection to the adapter was closed: ${RELEASE_UNCONFIRMED_CONSEQUENCE}`
      : `Stopping the debugger then failed (${stopFailed}), so whether its connection to the adapter was closed, ` +
        `and with it a debug port that belongs to the target, is not known. Whether the process is still running is not known`),

  closeStopFailed: (stopFailed: string) =>
    `Stopping the debugger failed (${stopFailed}): the session was removed all the same, and whether its ` +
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
    case 'worker-exit': return 'The worker exited during the handshake.';
  }
}

type Verdict = ReturnType<typeof classifyEnding>;
export interface EndingFields {
  message: string;
  released?: true;
  processEnded?: true;
  exitCode?: number;
  closedBy?: 'adapter' | 'worker';
  warning?: string;
}

interface Request {
  tool: 'wait' | 'list' | 'close' | 'detach' | 'restart' | 'summary';
  borrowed?: boolean;
  terminate?: boolean;
  diagnosis?: string;
  restartFailure?: { message: string; refused: boolean; missing: boolean };
  stopFailed?: string;
  detachFailure?: string;
  inactive?: boolean;
  resumeFailure?: { error?: string; reason?: string };
  separateTerminate?: boolean;
  fallback?: { released?: boolean; processEnded?: boolean; unconfirmed?: string };
}

function reason(act: DisconnectAct, cancellation?: string) {
  if (act.synthetic || act.outcome === 'synthetic') return 'synthetic response';
  if (act.outcome === 'refused') return `the debug adapter refused the request: ${act.message ?? 'no reason given'}`;
  if (act.closedBy === 'worker' && act.message === 'we closed during worker shutdown') return 'no answer (the server closed the connection during shutdown)';
  if (act.closedBy === 'worker') return act.message === 'we closed after waiting for the disconnect response'
    ? 'no answer (the server closed the connection at the bound)' : 'no answer (the server closed the connection)';
  if (act.closedBy === 'adapter') return 'no answer (the connection closed)';
  if (act.outcome === 'sent' || act.outcome === 'unknown') {
    return cancellation ? 'the server cancelled the wait during shutdown' : 'the outcome is unknown';
  }
  if (act.outcome === 'tracker' || act.outcome === 'socket' || /timed out/i.test(act.message ?? '')) {
    return `no answer (${act.message ?? act.outcome + ' timeout'})`;
  }
  return act.writeError ?? act.message ?? 'no answer';
}

function sentence(s: string) {
  return /[.!?]$/.test(s) ? s : s + '.';
}

export function composeEnding(v: Verdict, request: Request): EndingFields {
  const { first, acts, exitCode } = v;
  const { tool, fallback, stopFailed } = request;
  const closing = tool === 'close' || tool === 'detach';
  const borrowed = v.context.borrowed ?? request.borrowed;
  const parts: string[] = [];
  const warnings: string[] = [];
  const fields: EndingFields = { message: '' };
  const disconnects = acts.filter((a): a is DisconnectAct => a.kind === 'detach' || a.kind === 'terminate-disconnect');
  const final = disconnects.filter(a => a.outcome !== 'sent');
  const attempts = final.length ? final : disconnects.slice(-1);
  const hasTermination = attempts.some(act => act.kind === 'terminate-disconnect' && act.written) ||
    acts.some(act => act.kind === 'terminate' && act.outcome !== 'not-sent');
  const ended = v.processEnded || (!v.firstExit && fallback?.processEnded);
  // Keep the existing wait contract for an owned run with a native
  // pre-request exit. Its public field is exitCode, including zero.
  const ordinaryWait = tool === 'wait' && !borrowed && !v.afterWrite && (!v.source || v.source === 'adapter');
  if (ended && !ordinaryWait) fields.processEnded = true;
  if (exitCode !== undefined) {
    fields.exitCode = exitCode;
    const source = v.source && v.source !== 'adapter' ? ` (${v.source})` : '';
    const exit = v.afterWrite ? `Exit code ${exitCode} reported after the termination request`
      : ordinaryWait ? programExit(exitCode) : `The program exited with code ${exitCode}`;
    parts.push(exit + source + (tool === 'restart' ? ' during the restart' : ''));
  } else if (ended) {
    parts.push(borrowed || fallback?.processEnded ? endingMessages.detachProgramEnded() : 'The program ended without reporting an exit code');
  } else if (v.phase === 'failed') {
    const note = joinHandshakeDetail(handshakeNote(v), request.diagnosis ?? (first?.kind === 'error' ? first.message : undefined));
    if (note && handshakeNote(v) && tool === 'wait') return { message: note };
    if (note) parts.push(note);
    else parts.push("Debugging ended; the process's fate was not observed");
    const diagnostic = diagnosticNote(v);
    if (diagnostic && !note?.includes(diagnostic)) parts.push(diagnostic);
  }
  for (const code of v.laterCodes) if (code !== undefined) parts.push(`A second exited reported code ${code}`);

  if (request.restartFailure) {
    const { message, refused, missing } = request.restartFailure;
    const reply = refused ? `The adapter refused the restart request: ${message}`
      : /DAP client disconnected|connection closed/i.test(message) ? 'The restart request got no answer (the connection closed)'
      : missing ? message : `The restart request failed: ${message}`;
    fields.message = parts.length ? sentence(parts.join('. ') + '; ' + reply[0].toLowerCase() + reply.slice(1)) : reply;
    return fields;
  }

  for (const act of attempts) {
    // A shutdown disconnect written after the natural end isn't the
    // acknowledgement of a detach requested by the caller.
    if (act.beforeWrite && act.kind === 'detach' && act.written && !disconnects.some(a => a.outcome === 'sent')) continue;
    const why = reason(act, v.disconnectCancellation);
    if (act.closedBy) fields.closedBy = act.closedBy;
    if (act.kind === 'detach') {
      const channel = detachChannel(act);
      if (channel) {
        if (!ended && !v.firstExit) fields.released = true;
        parts.push(hasTermination ? `The debug adapter confirmed the detach by ${channel}` : endingMessages.detachReleased(channel));
      } else {
        const timedOut = fallback?.unconfirmed?.startsWith('no answer within ') && act.outcome === 'no-answer'
          ? fallback.unconfirmed : undefined;
        const detail = timedOut ? tool === 'detach' ? endingMessages.detachUnconfirmed(timedOut)
          : endingMessages.closeReleaseUnconfirmed(timedOut, stopFailed)
          : act.closedBy === 'adapter' && !act.synthetic && act.outcome === 'no-answer'
            ? 'The debug adapter did not confirm the release: no answer (the connection closed).'
          : sentence(act.written === false ? `No detach was sent: ${why}` : `Release not confirmed: ${why}`);
        parts.push(detail);
        warnings.push(detail);
      }
    } else if (closing) {
      if (act.written === false) parts.push(`No termination request was sent: ${why}`);
      else if (act.outcome === 'refused') parts.push(`The debug adapter refused the termination request: ${act.message ?? 'no reason given'}`);
      else if (!act.written) parts.push(`Termination request: ${why}`);
      else parts.push(`Termination requested; ${act.outcome === 'answered' && !act.synthetic ? 'the debug adapter answered' : why}` +
        (ended ? '' : "; the process's exit was not observed"));
    }
    if (act.motion) parts.push(`The debugger had a ${act.motion} step in flight (${act.motionAnswered ? 'answered without a stop' : 'unanswered'})`);
  }
  for (const act of acts) {
    if (act.kind === 'resume') {
      const detail = `Pre-detach resume ${act.outcome}${act.message ? ': ' + act.message : ''}`;
      parts.push(detail);
      if (act.outcome !== 'answered') warnings.push(sentence(detail));
    }
    if (act.kind === 'terminate') {
      switch (act.outcome) {
        case 'answered':
          parts.push('Termination requested; the debug adapter answered' + (ended ? '' : "; the process's exit was not observed"));
          break;
        case 'refused': parts.push(`The debug adapter refused the termination request: ${act.message ?? 'no reason given'}`); break;
        case 'not-sent': parts.push(`No termination request was sent: ${act.message ?? 'not submitted'}`); break;
        case 'unknown': parts.push('The outcome of a separate DAP terminate request is unknown'); break;
        case 'synthetic': parts.push('DAP terminate returned a synthetic response'); break;
        default: parts.push(`The termination request got no answer (${act.outcome} timeout)`);
      }
    }
  }
  if (!attempts.length && !v.firstExit && !ended) {
    if (v.channel) {
      fields.released = true;
      parts.push(endingMessages.detachReleased(v.channel));
    } else if (fallback?.released) {
      fields.released = true;
      parts.push(endingMessages.detachReleased());
    } else if (fallback?.unconfirmed) {
      const warning = tool === 'detach' ? endingMessages.detachUnconfirmed(fallback.unconfirmed)
        : endingMessages.closeReleaseUnconfirmed(fallback.unconfirmed, stopFailed);
      warnings.push(warning);
      parts.push(warning);
    } else if (request.terminate && !first) parts.push('The termination request outcome is unknown');
  }
  if (!parts.length) {
    if (first?.kind === 'terminated' && borrowed) parts.push('The debug adapter ended the session; whether the process still runs was not observed');
    else if (!borrowed && (first?.kind === 'terminated' || (!first && !closing && !acts.length))) parts.push('The program ended without reporting an exit code');
    else parts.push("Debugging ended; the process's fate was not observed");
  }
  for (const fact of [first, ...v.details]) {
    if ((fact?.kind === 'adapter-exit' || fact?.kind === 'worker-exit') && typeof fact.code === 'number' &&
        (fact === first || v.phase === 'failed')) {
      parts.push(`The ${fact.kind === 'adapter-exit' ? 'debug adapter' : 'worker'} exited with ${fact.code}`);
    }
  }
  if (request.separateTerminate && !acts.some(a => a.kind === 'terminate')) {
    parts.push('Whether a separate DAP terminate request was sent or answered is unknown');
  }
  for (const act of acts) if (act.kind === 'kill') {
    const observed = [first, ...v.details].some(d => d?.kind === 'worker-exit');
    parts.push(`The server requested a worker kill${act.outcome === 'accepted' ? '' : ' (' + act.outcome + ')'}; worker exit was ${observed ? '' : 'not '}observed`);
  }
  if (stopFailed && !warnings.some(w => w.includes(stopFailed))) warnings.push(endingMessages.closeStopFailed(stopFailed));
  if (request.inactive && (v.phase === 'failed' || request.terminate) && !fields.processEnded) {
    parts.push(request.terminate ? 'No termination request was sent: the session had ended' : 'No detach was sent: the session had ended');
  }
  if (request.inactive && !request.terminate && v.phase === 'ended' && first?.kind === 'terminated' && !ended && !fields.released) {
    parts.push('No detach was sent: the adapter had already ended the session');
  }
  if (request.resumeFailure && !acts.some(a => a.kind === 'resume')) {
    const { error, reason } = request.resumeFailure;
    warnings.push(`Could not resume the stopped target before detaching (${error ?? 'no answer'}); ${reason ?? 'the adapter asked for that resume before detaching'}`);
  }
  if (request.detachFailure) parts.push(endingMessages.detachFailed(request.detachFailure));
  if (warnings.length) fields.warning = warnings.join('; ');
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
  const { closed, endingAnswer, stopFailed, releaseUnconfirmed } = outcome;
  const message = closed ? `Closed debug session: ${id}` : `Failed to close debug session: ${id}`;
  const warning = endingAnswer?.warning ?? (releaseUnconfirmed !== undefined
    ? endingMessages.closeReleaseUnconfirmed(releaseUnconfirmed, stopFailed)
    : stopFailed !== undefined ? endingMessages.closeStopFailed(stopFailed) : undefined);
  return {
    success: closed && stopFailed === undefined,
    ...endingAnswer,
    message: endingAnswer ? `${message}. ${endingAnswer.message}` : message,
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
    const warning = endingMessages.detachJoinedClose(endingMessages.closeReleaseUnconfirmed(closed.releaseUnconfirmed, closed.stopFailed));
    return { message: warning, warning };
  }
}

export function listedEnding(record: EndingEvidence, diagnosis?: string, explanation?: { note?: string; data?: Record<string, unknown> }) {
  // endNote is reserved for adapter explanations and loss diagnostics.
  // An ordinary ending is not a loss, even when its message names a disconnect.
  const answer = endingFor(record, { tool: 'list', diagnosis: diagnosis ?? explanation?.note });
  return { note: explanation?.note ?? '', data: { ...explanation?.data, ...answer } };
}
