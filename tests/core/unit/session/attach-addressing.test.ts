/**
 * The attach-addressing verdict (issue #903): a request against a language's
 * declaration, before any session state changes.
 */
import { describe, it, expect, vi } from 'vitest';
import { JavascriptAdapterFactory } from '@debugmcp/adapter-javascript';
import { CppAdapterFactory } from '@debugmcp/adapter-cpp';
import { CobolAdapterFactory } from '@debugmcp/adapter-cobol';
import type { AdapterModes } from '@debugmcp/shared';
import { resolveAttachAddress, attachLocalityOf, attachPortHost, classifyAttachAddressing, readAttachModes } from '../../../../src/session/attach/attach-addressing.js';

const PORT_ONLY: AdapterModes = {
  launch: true,
  attach: 'spawn',
  attachBy: ['port'],
  attachHints: { processId: 'start the JVM with -agentlib:jdwp=... and pass port' }
};
const PID_ONLY: AdapterModes = {
  launch: true,
  attach: 'spawn',
  attachBy: ['processId'],
  attachHints: { port: 'CodeLLDB attaches by PID' }
};
const PID_PORT_URI: AdapterModes = { launch: true, attach: 'spawn', attachBy: ['processId', 'port', 'adapterConfig'] };
const PORT_URI: AdapterModes = {
  launch: true,
  attach: 'spawn',
  attachBy: ['port', 'adapterConfig'],
  attachHints: { processId: 'pass adapterConfig.vmServiceUri' }
};
const UNDECLARED: AdapterModes = { launch: true, attach: 'spawn' };

describe('declared processId aliases (#1656)', () => {
  const aliases = { target: 'processId' } as const;
  it('resolves an alias before checking locality and unsupported forms', () => {
    const modes = { ...PID_ONLY, attachAliases: aliases };
    const request = { adapterConfig: { target: 42 } };
    expect(classifyAttachAddressing('example', { ...request, host: 'localhost' }, modes))
      .toMatchObject({ ok: true, locality: 'pid', resolvedProcessId: 42 });
    expect(classifyAttachAddressing('example', { ...request, host: 'remote.example' }, modes))
      .toMatchObject({ ok: false, error: expect.stringContaining('not loopback') });
    expect(classifyAttachAddressing('example', { adapterConfig: { target: null } }, modes))
      .toMatchObject({ ok: false, error: expect.stringContaining('needs processId') });
  });

  it('keeps nested extras from changing the locality of port-only adapters', () => {
    expect(classifyAttachAddressing('example', {
      port: 5005, host: 'remote.example', adapterConfig: { processId: 42 }
    }, PORT_ONLY)).toMatchObject({ ok: true, locality: 'remote' });
  });

  it.each(['processId', 'adapterConfig.processId', 'adapterConfig.target'])('rejects an unsafe %s', key => {
    const value = '9007199254740993';
    const request = key === 'processId' ? { processId: value } : { adapterConfig: { [key.split('.')[1]]: value } };
    expect(classifyAttachAddressing('example', request, { ...PID_ONLY, attachAliases: aliases }))
      .toMatchObject({ ok: false, error: expect.stringContaining(key) });
  });

  it('accepts the safe integer boundary and resolves the nested ID on a PID/port adapter', () => {
    const request = { adapterConfig: { processId: String(Number.MAX_SAFE_INTEGER) } };
    expect(classifyAttachAddressing('javascript', request, PID_PORT_URI))
      .toMatchObject({ ok: true, locality: 'pid', resolvedProcessId: Number.MAX_SAFE_INTEGER });
  });

  it.each([' 42', '42 ', ' 042 '])('trims %j for every PID spelling', value => {
    expect(resolveAttachAddress({ processId: value }, { processId: value, target: value }, { attachAliases: aliases }))
      .toMatchObject({ processId: 42, inlineAttach: true });
  });

  it.each(['42.0', '1e3', '0x2a', true, false, Number.MAX_SAFE_INTEGER + 1, '9007199254740993'])(
    'names the invalid processId and shows the received value %j', processId => {
      expect(resolveAttachAddress({ processId }).error)
        .toBe('processId must be a positive safe integer; received ' + JSON.stringify(processId));
    }
  );

  it('describes structured input without echoing its contents', () => {
    const processId = { ignored: 'private' };
    expect(resolveAttachAddress({}, { processId }).error)
      .toBe('adapterConfig.processId must be a positive safe integer; received an object');
    expect(resolveAttachAddress({ processId: [42] }).error).toContain('received an array');
  });

  it('bounds the value shown for an invalid alias', () => {
    const target = 'abc'.repeat(1000) + 'tail';
    const { error } = resolveAttachAddress({}, { target }, { attachAliases: aliases });
    expect(error).toContain('adapterConfig.target must be a positive safe integer; received "abc');
    expect(error?.split('received ')[1]).toHaveLength(64);
    expect(error?.endsWith('…"')).toBe(true);
    expect(error).not.toContain('tail');
  });

  it('compares all three forms numerically and ignores an empty alias', () => {
    expect(resolveAttachAddress({ processId: '042' }, { processId: 42, target: '0042' }, { attachAliases: aliases }).error).toBeUndefined();
    expect(resolveAttachAddress({}, { target: '' }, { attachAliases: aliases }).error).toBeUndefined();
  });

  it('compares decimal strings and numbers only for declared aliases', () => {
    expect(resolveAttachAddress({ processId: 42 }, { target: '42' }, { attachAliases: aliases }).error).toBeUndefined();
    expect(resolveAttachAddress({ processId: 42 }, { target: 99 }).error).toBeUndefined();
    expect(resolveAttachAddress({ processId: 42 }, { target: 99 }, { attachAliases: aliases }).error).toContain('name different targets');
  });

  it.each(['bad', '4 2', '1e2', 0, -1, 1.5, true, 1e21])('rejects invalid target %j alone by name', target => {
    expect(resolveAttachAddress({}, { target }, { attachAliases: aliases }).error).toContain('adapterConfig.target');
  });
});

describe('attach host precedence (#1617)', () => {
  const aliases = new JavascriptAdapterFactory().getMetadata().modes?.attachAliases;

  it('checks a declared host against the inspector URI (#1352)', () => {
    const websocketAddress = 'ws://remote.example:9229/id';
    expect(resolveAttachAddress({}, { address: 'other', websocketAddress }, { attachAliases: aliases }).error).toContain('name different targets');
    expect(resolveAttachAddress({}, { address: 'REMOTE.example', websocketAddress }, { attachAliases: aliases }).error).toBeUndefined();
  });

  it.each(['', null, undefined])('treats an empty host as absent in %j', host => {
    expect(resolveAttachAddress({ host }, { address: 'remote.example' }, { attachAliases: aliases }).error).toBeUndefined();
  });

  it.each([
    { host: 'dialled.example' },
    { connect: { host: 'dialled.example' } },
    { vmServiceUri: 'ws://dialled.example:8181/ws' }
  ])('prefers the transformed host in %j over the request host', config => {
    expect(attachPortHost({ host: 'requested.example', port: 8181 }, config)).toBe('dialled.example');
  });
});

describe('classifyAttachAddressing', () => {
  it('accepts the forms the language declares and records locality', () => {
    expect(classifyAttachAddressing('java', { port: 5005 }, PORT_ONLY)).toEqual({ ok: true, locality: 'loopback', declared: true });
    expect(classifyAttachAddressing('java', { host: '10.0.0.5', port: 5005 }, PORT_ONLY)).toEqual({ ok: true, locality: 'remote', declared: true });
    expect(classifyAttachAddressing('cpp', { processId: 4242 }, PID_ONLY)).toEqual({ ok: true, locality: 'pid', declared: true, resolvedProcessId: 4242 });
    expect(classifyAttachAddressing('javascript', { processId: '4242', port: 9229 }, PID_PORT_URI)).toEqual({ ok: true, locality: 'pid', declared: true, resolvedProcessId: 4242 });
  });

  it('refuses processId by name on a port-only language, quoting the hint and the accepted forms', () => {
    const verdict = classifyAttachAddressing('java', { processId: 4242 }, PORT_ONLY);
    expect(verdict.ok).toBe(false);
    if (verdict.ok) return;
    expect(verdict.error).toMatch(/'java' does not attach by processId/);
    expect(verdict.error).toMatch(/-agentlib:jdwp/);
    expect(verdict.error).toMatch(/takes: port/);
  });

  it('refuses processId even when a port is given too (no more silent drop)', () => {
    const verdict = classifyAttachAddressing('python', { processId: 4242, port: 5678 }, PORT_ONLY);
    expect(verdict.ok).toBe(false);
  });

  it('refuses port by name on a PID-only language', () => {
    const verdict = classifyAttachAddressing('cpp', { port: 1234 }, PID_ONLY);
    expect(verdict.ok).toBe(false);
    if (verdict.ok) return;
    expect(verdict.error).toMatch(/'cpp' does not attach by port/);
    expect(verdict.error).toMatch(/CodeLLDB attaches by PID/);
    expect(verdict.error).toMatch(/takes: processId/);
  });

  it('refuses a remote host beside a processId on every language, with the remedy the language has', () => {
    const cpp = classifyAttachAddressing('cpp', { processId: 1, host: '10.0.0.5' }, PID_ONLY);
    expect(cpp.ok).toBe(false);
    if (!cpp.ok) {
      expect(cpp.error).toMatch(/host 10\.0\.0\.5 is not loopback/);
      expect(cpp.error).toMatch(/attaches to a local PID only/);
    }
    // JavaScript accepts a port too, so the PID attach would otherwise pass this
    // gate and fail inside the adapter after the session changed state.
    const js = classifyAttachAddressing('javascript', { processId: 1, host: '10.0.0.5' }, PID_PORT_URI);
    expect(js.ok).toBe(false);
    if (!js.ok) {
      expect(js.error).toMatch(/host 10\.0\.0\.5 is not loopback/);
      expect(js.error).toMatch(/by host and port without processId/);
    }
    const loopback = classifyAttachAddressing('cpp', { processId: 1, host: 'localhost' }, PID_ONLY);
    expect(loopback).toEqual({ ok: true, locality: 'pid', declared: true, resolvedProcessId: 1 });
  });

  it('refuses a remote host alone on a PID-only language', () => {
    const verdict = classifyAttachAddressing('cpp', { host: '10.0.0.5' }, PID_ONLY);
    expect(verdict.ok).toBe(false);
    if (!verdict.ok) expect(verdict.error).toMatch(/'cpp' does not attach by host/);
  });

  it('refuses a request that names neither processId nor port on a language with no adapterConfig form', () => {
    const java = classifyAttachAddressing('java', {}, PORT_ONLY);
    expect(java.ok).toBe(false);
    if (!java.ok) expect(java.error).toMatch(/'java' attach needs port/);
    const cpp = classifyAttachAddressing('cpp', { adapterConfig: { program: '/x' } }, PID_ONLY);
    expect(cpp.ok).toBe(false);
    if (!cpp.ok) expect(cpp.error).toMatch(/'cpp' attach needs processId/);
  });

  it('leaves the empty request to the adapter when it accepts adapterConfig addressing', () => {
    expect(classifyAttachAddressing('dart', { adapterConfig: { vmServiceUri: 'ws://127.0.0.1:8181/abc=/ws' } }, PORT_URI))
      .toEqual({ ok: true, locality: 'loopback', declared: true });
    expect(classifyAttachAddressing('javascript', {}, PID_PORT_URI)).toEqual({ ok: true, locality: 'unknown', declared: true });
  });

  it('skips the gate, declared false, when the factory declares no attachBy', () => {
    expect(classifyAttachAddressing('x', { processId: 1 }, UNDECLARED)).toEqual({ ok: true, locality: 'pid', declared: false, resolvedProcessId: 1 });
    expect(classifyAttachAddressing('x', { port: 1 }, undefined)).toEqual({ ok: true, locality: 'loopback', declared: false });
  });

  it('treats an empty-string processId as absent', () => {
    expect(classifyAttachAddressing('java', { processId: '', port: 5005 }, PORT_ONLY)).toEqual({ ok: true, locality: 'loopback', declared: true });
  });
});

describe('attachLocalityOf', () => {
  it.each([
    { host: '127.0.0.1', adapterConfig: undefined, expected: 'loopback' },
    { host: 'remote.example', adapterConfig: undefined, expected: 'remote' },
    { host: undefined, adapterConfig: { host: '127.0.0.1' }, expected: 'loopback' },
    { host: undefined, adapterConfig: { host: 'remote.example' }, expected: 'remote' },
    { host: '127.0.0.1', adapterConfig: { host: '127.0.0.1' }, expected: 'loopback' },
    { host: '127.0.0.1', adapterConfig: { host: 'remote.example' }, expected: 'remote' },
    { host: 'remote.example', adapterConfig: { host: '127.0.0.1' }, expected: 'loopback' },
    { host: 'remote.example', adapterConfig: { host: 'remote.example' }, expected: 'remote' }
  ])('uses the effective merged host for port attaches: %j (#1288)', ({ expected, ...addressing }) => {
    expect(attachLocalityOf({ port: 9229, ...addressing })).toBe(expected);
  });
  it('reads a PID as this host, a port by its host, a URI by its hostname', () => {
    expect(attachLocalityOf({ processId: 7 })).toBe('pid');
    expect(attachLocalityOf({ processId: 7, host: '10.0.0.5', port: 9229 })).toBe('pid');
    expect(attachLocalityOf({ port: 5678 })).toBe('loopback');
    expect(attachLocalityOf({ port: 5678, host: '[::1]' })).toBe('loopback');
    expect(attachLocalityOf({ port: 5678, host: 'debug-pod' })).toBe('remote');
    expect(attachLocalityOf({ adapterConfig: { vmServiceUri: 'ws://127.0.0.1:8181/tok=/ws' } })).toBe('loopback');
    expect(attachLocalityOf({ adapterConfig: { websocketAddress: 'ws://10.1.2.3:9229/uuid' } })).toBe('remote');
    expect(attachLocalityOf({ adapterConfig: { vmServiceUri: 'not a uri' } })).toBe('unknown');
    expect(attachLocalityOf({ adapterConfig: { vmServiceInfoFile: '/tmp/info.json' } })).toBe('unknown');
    expect(attachLocalityOf({})).toBe('unknown');
  });
});

describe('an attach target chosen by a command list (#1654)', () => {
  const cpp = new CppAdapterFactory().getMetadata().modes;
  const cobol = new CobolAdapterFactory().getMetadata().modes;
  const commands = ['gdb-remote 127.0.0.1:1234'];

  it.each([['cpp', cpp], ['cobol', cobol]] as const)('%s reports processCreateCommands and leaves the target unverified', (language, modes) => {
    const request = { processId: 42, adapterConfig: { processCreateCommands: commands } };
    expect(resolveAttachAddress({ processId: 42 }, request.adapterConfig, modes))
      .toEqual({ processId: 42, port: undefined, inlineAttach: true, targetChosenBy: ['processCreateCommands'] });
    expect(classifyAttachAddressing(language, request, modes)).toEqual({
      ok: true, locality: 'unknown', declared: true, resolvedProcessId: 42, targetChosenBy: ['processCreateCommands']
    });
  });

  it('reads the key at the top level too, where a direct start_debugging attach puts it', () => {
    const dapLaunchArgs: Record<string, unknown> = { request: 'attach', processId: 42, processCreateCommands: commands };
    expect(resolveAttachAddress(dapLaunchArgs, {}, cpp).targetChosenBy)
      .toEqual(['processCreateCommands']);
  });

  it('keeps the host and port of the same request from making it local again', () => {
    const request = { processId: 42, adapterConfig: { port: 1234, host: '127.0.0.1', processCreateCommands: commands } };
    expect(classifyAttachAddressing('cpp', request, cpp)).toMatchObject({ ok: true, locality: 'unknown' });
  });

  it.each([
    ['an empty list', { processCreateCommands: [] }],
    ['an absent key', {}],
    ['null', { processCreateCommands: null }],
    ['an empty string', { processCreateCommands: '' }],
    ['initCommands (measured: the attach to the PID wins)', { initCommands: commands }],
    ['targetCreateCommands (measured: the engine refuses the attach)', { targetCreateCommands: commands }],
    ['preRunCommands (not measured)', { preRunCommands: commands }],
    ['postRunCommands (not measured)', { postRunCommands: commands }]
  ])('changes nothing for %s', (_, adapterConfig) => {
    const baseline = classifyAttachAddressing('cpp', { processId: 42 }, cpp);
    expect(baseline).toEqual({ ok: true, locality: 'pid', declared: true, resolvedProcessId: 42 });
    expect(classifyAttachAddressing('cpp', { processId: 42, adapterConfig }, cpp)).toEqual(baseline);
    expect(resolveAttachAddress({ processId: 42 }, adapterConfig, cpp))
      .toEqual(resolveAttachAddress({ processId: 42 }, {}, cpp));
  });

  it('changes nothing on a language that does not declare the key', () => {
    const js = new JavascriptAdapterFactory().getMetadata().modes;
    const adapterConfig = { processCreateCommands: commands };
    expect(classifyAttachAddressing('javascript', { processId: 42, adapterConfig }, js))
      .toEqual(classifyAttachAddressing('javascript', { processId: 42 }, js));
    expect(classifyAttachAddressing('cpp', { processId: 42, adapterConfig }, PID_ONLY))
      .toEqual({ ok: true, locality: 'pid', declared: true, resolvedProcessId: 42 });
  });

  // #1654 review, Major 3: adapterConfig is merged over the top level, so its
  // own key is the value the engine receives, whatever it holds.
  it.each([
    ['an empty adapterConfig list over a top-level one', { processCreateCommands: commands }, { processCreateCommands: [] }, undefined],
    ['a null adapterConfig value over a top-level list', { processCreateCommands: commands }, { processCreateCommands: null }, undefined],
    ['an adapterConfig list over an empty top-level one', { processCreateCommands: [] }, { processCreateCommands: commands }, ['processCreateCommands']],
    ['a top-level list with no adapterConfig key', { processCreateCommands: commands }, {}, ['processCreateCommands']]
  ])('judges %s by the value that wins the merge', (_, outer, inner, expected) => {
    const topLevel: Record<string, unknown> = { request: 'attach', processId: 42, ...outer };
    expect(resolveAttachAddress(topLevel, inner, cpp).targetChosenBy).toEqual(expected);
  });

  it('does not make a launch-mode creation attach by itself', () => {
    expect(resolveAttachAddress({}, { processCreateCommands: commands }, cpp).inlineAttach).toBe(false);
  });
});

describe('readAttachModes (#1654 review, Major 4)', () => {
  const cppMeta = new CppAdapterFactory().getMetadata();

  it('tells a factory that declares nothing from one that could not be read', async () => {
    expect(await readAttachModes('x', async () => ({}))).toEqual({ ok: true, modes: undefined });
    expect(await readAttachModes('cpp', async () => cppMeta)).toEqual({ ok: true, modes: cppMeta.modes });
  });

  it('retries a failed read once', async () => {
    const read = vi.fn().mockRejectedValueOnce(new Error('load failed')).mockResolvedValueOnce(cppMeta);
    expect(await readAttachModes('cpp', read)).toEqual({ ok: true, modes: cppMeta.modes });
    expect(read).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['rejects', () => Promise.reject(new Error('load failed'))],
    ['answers no factory', () => Promise.resolve(undefined)],
    ['throws synchronously', () => { throw new Error('getMetadata threw'); }]
  ])('refuses by name when the read %s twice', async (_, failure) => {
    const read = vi.fn(failure);
    const verdict = await readAttachModes('cpp', read);
    expect(verdict).toMatchObject({ ok: false, error: expect.stringContaining("the 'cpp' adapter's declaration of the attach forms and keys it accepts could not be read") });
    expect(verdict.ok ? '' : verdict.error).not.toContain('did not load');
    expect(read).toHaveBeenCalledTimes(2);
  });
});

describe('inline attach selection (#1659)', () => {
  it('leaves a bare host, empty values and undeclared aliases on launch', () => {
    expect(resolveAttachAddress({ host: 'localhost', processId: '' }, { pid: 42, port: null }, PID_ONLY).inlineAttach).toBe(false);
    expect(resolveAttachAddress({}, { target: '' }, { attachAliases: { target: 'uri' } }).inlineAttach).toBe(false);
    expect(resolveAttachAddress({}, { port: 42 }, PID_ONLY).inlineAttach).toBe(false);
    expect(classifyAttachAddressing('example', { adapterConfig: { port: 42 } }, PID_ONLY).ok).toBe(false);
    expect(resolveAttachAddress({}, { processId: 42 }, { attach: 'none' }).inlineAttach).toBe(false);
  });

  it('uses the nested port for the same addressing gate and locality', () => {
    expect(classifyAttachAddressing('example', { adapterConfig: { port: 1234, host: 'remote' } }, PORT_ONLY))
      .toMatchObject({ ok: true, locality: 'remote' });
  });

  it('lets an explicit target override a shared launch key', () => {
    const modes = new JavascriptAdapterFactory().getMetadata().modes;
    expect(resolveAttachAddress({ port: 9229 }, { attachSimplePort: 9229 }, modes))
      .toMatchObject({ inlineAttach: true });
    expect(resolveAttachAddress({}, { address: 'remote' }, modes).inlineAttach).toBe(false);
    expect(resolveAttachAddress({ port: 9229 }, { address: 'remote' }, modes).inlineAttach).toBe(true);
  });
});
