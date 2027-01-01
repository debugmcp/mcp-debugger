/**
 * The one reading of a `threads` list against an engine's declared
 * placeholders (issue #1643), shared by the engine-wire funnel and the COBOL
 * shim's own read of CodeLLDB.
 */
import { describe, expect, it } from 'vitest';
import {
  ENGINE_THREADS_UNLISTED_FIELD,
  GoAdapterPolicy,
  LLDB_THREAD_PLACEHOLDERS,
  readThreadList,
  threadsUnlistedOf,
  type ThreadPlaceholder
} from '@debugmcp/shared';

const go = GoAdapterPolicy.threadPlaceholders as ReadonlyArray<ThreadPlaceholder>;

describe('readThreadList (issue #1643)', () => {
  it('reads the documented singleton as its meaning, and empties the list', () => {
    expect(readThreadList([{ id: 0, name: '' }], LLDB_THREAD_PLACEHOLDERS)).toEqual({ threads: [], unlisted: 'running' });
    expect(readThreadList([{ id: -1, name: 'Current' }], go)).toEqual({ threads: [], unlisted: 'running' });
    expect(readThreadList([{ id: 1, name: 'Dummy' }], go)).toEqual({ threads: [], unlisted: 'unavailable' });
  });

  it('removes each declared entry from a mixed list and keeps the real threads in order, with no verdict', () => {
    const real = [{ id: 7, name: 'thread #1' }, { id: 9, name: 'thread #2' }];
    expect(readThreadList([real[0], { id: 0, name: '' }, real[1]], LLDB_THREAD_PLACEHOLDERS)).toEqual({ threads: real });
    const goroutine = { id: 1, name: '* [Go 1] main.main (Thread 4242)' };
    expect(readThreadList([{ id: -1, name: 'Current' }, goroutine], go)).toEqual({ threads: [goroutine] });
  });

  it('reads a list of placeholders only, in a shape no engine documents, as unavailable', () => {
    expect(readThreadList([{ id: -1, name: 'Current' }, { id: 1, name: 'Dummy' }], go)).toEqual({ threads: [], unlisted: 'unavailable' });
    expect(readThreadList([{ id: 0, name: '' }, { id: 0, name: '' }], LLDB_THREAD_PLACEHOLDERS)).toEqual({ threads: [], unlisted: 'unavailable' });
  });

  it('matches exactly on id and name: a real thread equal to another engine\'s placeholder is untouched', () => {
    // js-debug's one real thread has id 0, and it declares no placeholder.
    expect(readThreadList([{ id: 0, name: '' }], undefined)).toBeUndefined();
    expect(readThreadList([{ id: 0, name: 'main' }], LLDB_THREAD_PLACEHOLDERS)).toBeUndefined();
    expect(readThreadList([{ id: -1, name: 'current' }], go)).toBeUndefined();
    expect(readThreadList([{ id: 1, name: '[Go 1] main.Dummy' }], go)).toBeUndefined();
    expect(readThreadList([{ id: '0', name: '' }], LLDB_THREAD_PLACEHOLDERS)).toBeUndefined();
    expect(readThreadList([], LLDB_THREAD_PLACEHOLDERS)).toBeUndefined();
  });
});

describe('threadsUnlistedOf (issue #1643)', () => {
  const answer = (body: unknown, success = true) => ({ type: 'response', seq: 1, request_seq: 1, command: 'threads', success, body });

  it('reads the verdict only on a successful answer whose list is empty, and only a closed reason', () => {
    expect(threadsUnlistedOf(answer({ threads: [], [ENGINE_THREADS_UNLISTED_FIELD]: 'running' }))).toBe('running');
    expect(threadsUnlistedOf(answer({ threads: [], [ENGINE_THREADS_UNLISTED_FIELD]: 'unavailable' }))).toBe('unavailable');
    expect(threadsUnlistedOf(answer({ threads: [], [ENGINE_THREADS_UNLISTED_FIELD]: 'paused' }))).toBeUndefined();
    expect(threadsUnlistedOf(answer({ threads: [{ id: 1, name: 'a' }], [ENGINE_THREADS_UNLISTED_FIELD]: 'running' }))).toBeUndefined();
    expect(threadsUnlistedOf(answer({ threads: [], [ENGINE_THREADS_UNLISTED_FIELD]: 'running' }, false))).toBeUndefined();
    expect(threadsUnlistedOf(answer({ threads: [] }))).toBeUndefined();
    expect(threadsUnlistedOf(undefined)).toBeUndefined();
  });
});
