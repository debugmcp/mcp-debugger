/**
 * Tests ProcessManagerImpl: spawn delegation to child_process.spawn (command/args/options,
 * default-args, and spawn-error propagation) plus exec return-type edge-case handling for the
 * promisified exec function.
 */
import { vi, describe, it, expect, beforeEach, afterEach } from 'vitest';

// Mock modules - vi.mock is hoisted, so we can't use external variables
vi.mock('child_process', () => ({
  spawn: vi.fn(),
  exec: vi.fn(),
  execFile: vi.fn()
}));

vi.mock('util', () => ({
  promisify: vi.fn((fn: any) => {
    // Return a function that uses our controlled behavior
    // We'll access the control variables from the global scope
    return async (...args: any[]) => {
      // Access from global
      const behavior = (globalThis as any).__promisifyBehavior || 'resolve';
      const result = (globalThis as any).__promisifyResult || null;
      
      if (behavior === 'reject') {
        throw result;
      }
      return result;
    };
  })
}));

// Now import the class and mocked functions
import { ProcessManagerImpl } from '../../../src/implementations/process-manager-impl.js';
import { spawn } from 'child_process';
import { commandNamed } from '../../test-utils/helpers/command-name.js';

describe('ProcessManagerImpl', () => {
  let processManager: ProcessManagerImpl;
  let consoleWarnSpy: any;

  beforeEach(() => {
    vi.clearAllMocks();
    processManager = new ProcessManagerImpl();
    consoleWarnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    
    // Reset promisify behavior using global variables
    (globalThis as any).__promisifyResult = null;
    (globalThis as any).__promisifyBehavior = 'resolve';
  });

  afterEach(() => {
    consoleWarnSpy.mockRestore();
    // Clean up globals
    delete (globalThis as any).__promisifyResult;
    delete (globalThis as any).__promisifyBehavior;
  });

  describe('spawn', () => {
    it('should spawn a process with given command and args', () => {
      const mockProcess = {
        pid: 12345,
        stdout: { on: vi.fn() },
        stderr: { on: vi.fn() },
        on: vi.fn(),
        kill: vi.fn()
      };
      (spawn as any).mockReturnValue(mockProcess);
      
      const result = processManager.spawn('node', ['--version'], { cwd: '/test/dir', env: { NODE_ENV: 'test' } });
      
      expect(spawn).toHaveBeenCalledWith(commandNamed('node'), ['--version'], { windowsHide: true, cwd: '/test/dir', env: { NODE_ENV: 'test' } });
      expect(result).toBe(mockProcess);
    });

    it('should spawn a process without options', () => {
      const mockProcess = { pid: 12345, stdout: { on: vi.fn() }, stderr: { on: vi.fn() }, on: vi.fn(), kill: vi.fn() };
      (spawn as any).mockReturnValue(mockProcess);
      
      const result = processManager.spawn('ls', ['-la']);
      
      expect(spawn).toHaveBeenCalledWith(commandNamed('ls'), ['-la'], { windowsHide: true });
      expect(result).toBe(mockProcess);
    });

    it('should handle spawn errors', () => {
      (spawn as any).mockImplementation(() => { throw new Error('Command not found'); });
      
      expect(() => processManager.spawn('invalid-command', [])).toThrow('Command not found');
    });

    it('should spawn a process with default empty args when args not provided', () => {
      const mockProcess = { pid: 12345, stdout: { on: vi.fn() }, stderr: { on: vi.fn() }, on: vi.fn(), kill: vi.fn() };
      (spawn as any).mockReturnValue(mockProcess);
      
      // Call spawn without args parameter to test default value
      const result = processManager.spawn('pwd');
      
      expect(spawn).toHaveBeenCalledWith(commandNamed('pwd'), [], { windowsHide: true });
      expect(result).toBe(mockProcess);
    });

    it('should default windowsHide to true but let callers opt out (#215)', () => {
      const mockProcess = { pid: 12345, stdout: { on: vi.fn() }, stderr: { on: vi.fn() }, on: vi.fn(), kill: vi.fn() };
      (spawn as any).mockReturnValue(mockProcess);

      processManager.spawn('node', [], { windowsHide: false });

      expect(spawn).toHaveBeenCalledWith(commandNamed('node'), [], { windowsHide: false });
    });
  });

  // Starts a program by name with its arguments, no shell: what the doctor's docker check uses.
  describe('execFile', () => {
    it('returns the output of the program', async () => {
      (globalThis as any).__promisifyBehavior = 'resolve';
      (globalThis as any).__promisifyResult = { stdout: 'out', stderr: 'err' };

      await expect(processManager.execFile('docker', ['ps'])).resolves.toEqual({ stdout: 'out', stderr: 'err' });
    });

    it('rejects when the program cannot be started', async () => {
      (globalThis as any).__promisifyBehavior = 'reject';
      (globalThis as any).__promisifyResult = new Error('spawn docker ENOENT');

      await expect(processManager.execFile('docker', ['ps'])).rejects.toThrow('spawn docker ENOENT');
    });
  });

  describe('exec', () => {
    it('should handle promisify returning object with stdout/stderr properties (line 22)', async () => {
      // Set promisify to return an object with stdout/stderr
      (globalThis as any).__promisifyResult = {
        stdout: 'output from command',
        stderr: 'error output'
      };

      const result = await processManager.exec('test-command');
      
      expect(result).toEqual({ 
        stdout: 'output from command',
        stderr: 'error output'
      });
    });

    it('should throw on promisify returning array (dead branch removed)', async () => {
      // Array return is not a real promisify(exec) shape — falls through to error
      (globalThis as any).__promisifyResult = ['array stdout', 'array stderr'];

      await expect(processManager.exec('array-command')).rejects.toThrow(
        '[ProcessManagerImpl] execAsync resolved to unexpected type: object'
      );
    });

    it('should throw on promisify returning string (dead branch removed)', async () => {
      // String return is not a real promisify(exec) shape — falls through to error
      (globalThis as any).__promisifyResult = 'string output';

      await expect(processManager.exec('string-command')).rejects.toThrow(
        '[ProcessManagerImpl] execAsync resolved to unexpected type: string'
      );
    });

    it('should throw on promisify returning unexpected type (number)', async () => {
      // Set promisify to return an unexpected type (number)
      (globalThis as any).__promisifyResult = 42;

      await expect(processManager.exec('unexpected-command')).rejects.toThrow(
        '[ProcessManagerImpl] execAsync resolved to unexpected type: number'
      );
    });

    it('should throw on promisify returning null', async () => {
      // Set promisify to return null
      (globalThis as any).__promisifyResult = null;

      await expect(processManager.exec('null-command')).rejects.toThrow(
        '[ProcessManagerImpl] execAsync resolved to unexpected type: object'
      );
    });

    it('should throw on promisify returning object without stdout/stderr', async () => {
      // Set promisify to return an object without stdout/stderr properties
      (globalThis as any).__promisifyResult = { foo: 'bar', baz: 123 };

      await expect(processManager.exec('object-command')).rejects.toThrow(
        '[ProcessManagerImpl] execAsync resolved to unexpected type: object'
      );
    });

    it('should throw on empty array from promisify (dead branch removed)', async () => {
      // Empty array is not a real promisify(exec) shape — falls through to error
      (globalThis as any).__promisifyResult = [];

      await expect(processManager.exec('empty-array-command')).rejects.toThrow(
        '[ProcessManagerImpl] execAsync resolved to unexpected type: object'
      );
    });

    it('should handle exec errors', async () => {
      const error = new Error('Command failed');
      (globalThis as any).__promisifyBehavior = 'reject';
      (globalThis as any).__promisifyResult = error;

      await expect(processManager.exec('invalid-command')).rejects.toThrow('Command failed');
    });

    it('should handle exec with non-error code (error object passed to callback)', async () => {
      const error: any = new Error('Command failed with code');
      error.code = 127;
      error.stdout = 'partial stdout';
      error.stderr = 'actual stderr';

      (globalThis as any).__promisifyBehavior = 'reject';
      (globalThis as any).__promisifyResult = error;
      
      await expect(processManager.exec('failing-command')).rejects.toThrow('Command failed with code');
      
      // Check that the error object received by the catch block in the test has the properties
      try {
        await processManager.exec('failing-command');
      } catch (e: any) {
        expect(e.code).toBe(127);
        expect(e.stdout).toBe('partial stdout');
        expect(e.stderr).toBe('actual stderr');
      }
    });
  });
});
