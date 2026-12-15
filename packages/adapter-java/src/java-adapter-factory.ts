/**
 * Java Adapter Factory
 *
 * Factory for creating Java debug adapter instances.
 * Uses JDI bridge (JdiDapServer) as the underlying DAP server.
 */
import { IDebugAdapter } from '@debugmcp/shared';
import { IAdapterFactory, AdapterDependencies, AdapterMetadata, FactoryValidationResult, ToolchainDescription } from '@debugmcp/shared';
import { toolchainComponent } from '@debugmcp/shared';
import { JavaDebugAdapter } from './java-debug-adapter.js';
import { DebugLanguage } from '@debugmcp/shared';
import { findJavaWithVersion } from './utils/java-utils.js';
import { resolveJdiBridgeClassDir, isJdiBridgeStale } from './utils/jdi-resolver.js';

/**
 * The details shape validate() emits and describeToolchain() reads — keeping
 * producer and consumer on one alias makes key renames compiler-checked
 * within this package (issue #435).
 */
type JavaToolchainDetails = {
  javaPath?: string;
  javaVersion?: string;
  jdiBridgeDir?: string;
  /** Source newer than the compiled class; the next launch recompiles (issue #646). */
  jdiBridgeStale?: boolean;
  platform: string;
  arch: string;
  timestamp: string;
};

/**
 * Factory for creating Java debug adapters
 */
export class JavaAdapterFactory implements IAdapterFactory {
  /**
   * Create a new Java debug adapter instance
   */
  createAdapter(dependencies: AdapterDependencies): IDebugAdapter {
    return new JavaDebugAdapter(dependencies);
  }

  /**
   * Get metadata about the Java adapter
   */
  getMetadata(): AdapterMetadata {
    return {
      language: DebugLanguage.JAVA,
      displayName: 'Java',
      version: '0.2.0',
      author: 'mcp-debugger team',
      description: 'Debug Java applications using JDI bridge (JdiDapServer)',
      documentationUrl: 'https://github.com/debugmcp/mcp-debugger/docs/java',
      minimumDebuggerVersion: '0.18.0',
      fileExtensions: ['.java'],
      // Attach spawns the local JDI bridge (needs a JDK)
      modes: {
        launch: true,
        attach: 'spawn',
        // Port-only: JDWP has no PID step, a JVM opens its agent port at start-up (issue #903, #895)
        attachBy: ['port'],
        attachHints: {
          processId:
            'JDWP has no PID step; start the JVM with -agentlib:jdwp=transport=dt_socket,server=y,suspend=n,address=127.0.0.1:<port> and pass that port'
        }
      },
      icon: 'data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHZpZXdCb3g9IjAgMCAxMjggMTI4Ij48cGF0aCBmaWxsPSIjRTc2RjAwIiBkPSJNNDcuNiA3Ni41cy00LjYgMi43IDMuMyAzLjZjOS41IDEuMSAxNC40LjkgMjQuOS0xLjEgMCAwIDIuOCAxLjcgNi42IDMuMi0yMy40IDEwLTUzLTAuNi0zNC44LTUuN3ptLTIuOS0xMy4xcy01LjIgMy44IDIuNyA0LjZjMTAuMiAxLjEgMTguMiAxLjIgMzIuMS0xLjYgMCAwIDEuOSAyIDQuOSAzLjEtMjguMyA4LjMtNTkuOC42LTM5LjctNi4xeiIvPjxwYXRoIGZpbGw9IiM1MzgyQTEiIGQ9Ik02OS40IDQ1LjFjNS43IDYuNi0xLjUgMTIuNS0xLjUgMTIuNXMxNC41LTcuNSA3LjktMTYuOWMtNi4yLTguOC0xMC45LTEzLjIgMTQuNy0yOC4yIDAgMC00MC4yIDEwLTIxLjEgMzIuNnoiLz48cGF0aCBmaWxsPSIjRTc2RjAwIiBkPSJNOTUuOCA4My45czMuNCAyLjgtMy44IDVjLTEzLjUgNC4xLTU2LjIgNS4zLTY4LjEuMi00LjMtMS45IDMuOC00LjQgNi40LTUgMi43LS42IDQuMi0uNSA0LjItLjUtNC44LTMuNC0zMS4zIDYuNy0xMy40IDkuNSA0OC42IDcuNyA4OC42LTMuNSA3NC43LTkuMnpNNDkuOSA1NS42cy0yMi4yIDUuMy03LjkgNy4yYzYuMS44IDE4LjIuNiAyOS41LS4zIDkuMi0uOCAxOC41LTIuNCAxOC41LTIuNHMtMy4zIDEuNC01LjYgM2MtMjIuOCA2LTY2LjggMy4yLTU0LjEtMi45IDEwLjctNS4yIDE5LjYtNC42IDE5LjYtNC42ek04NS43IDcxLjJjMjMuMS0xMiAxMi40LTIzLjYgNS0yMiAtMS44LjQtMi42LjctMi42LjdzLjctMS4xIDItMS41YzE0LjctNS4yIDI2IDE1LjItNC44IDIzLjMgMCAwIC40LS4zLjQtLjV6Ii8+PHBhdGggZmlsbD0iIzUzODJBMSIgZD0iTTc2LjUgMS45czEyLjggMTIuOC0xMi4xIDMyLjVjLTIwIDE1LjgtNC42IDI0LjggMCAzNS4xLTExLjctMTAuNS0yMC4yLTE5LjgtMTQuNS0yOC40QzU4LjMgMjguNCA4MS4xIDIyIDc2LjUgMS45eiIvPjxwYXRoIGZpbGw9IiNFNzZGMDAiIGQ9Ik01MS40IDEwNC41YzIyLjIgMS40IDU2LjMtLjggNTcuMS0xMS4zIDAgMC0xLjYgNC0xOC40IDcuMi0xOSAzLjYtNDIuNCAzLjItNTYuMy45IDAgMCAyLjggMi40IDE3LjYgMy4yeiIvPjwvc3ZnPg==',
    };
  }

  /**
   * Validate that the factory can create adapters in current environment
   */
  async validate(): Promise<FactoryValidationResult> {
    const errors: string[] = [];
    const warnings: string[] = [];
    let javaPath: string | undefined;
    let javaVersion: string | undefined;
    let jdiBridgeDir: string | undefined;

    // Check JDI bridge
    const resolvedBridge = resolveJdiBridgeClassDir();
    let jdiBridgeStale = false;
    if (!resolvedBridge) {
      warnings.push('JDI bridge not compiled. Run: pnpm --filter @debugmcp/adapter-java run build:adapter');
    } else {
      jdiBridgeDir = resolvedBridge;
      jdiBridgeStale = isJdiBridgeStale();
      if (jdiBridgeStale) {
        warnings.push(`JDI bridge source is newer than the compiled class at ${resolvedBridge}; the next launch recompiles it (javac required). Or run: pnpm --filter @debugmcp/adapter-java run build:adapter`);
      }
    }

    // Check Java
    try {
      // One `java -version` validates the executable and reads its version (issue #969)
      const java = await findJavaWithVersion();
      javaPath = java.path;
      javaVersion = java.version || undefined;

      if (javaVersion) {
        // Parse major version: "17.0.1" -> 17, "1.8.0_301" -> 8
        const parts = javaVersion.split('.');
        const major = parseInt(parts[0], 10);
        const effectiveMajor = major === 1 ? parseInt(parts[1], 10) : major;

        if (effectiveMajor < 21) {
          warnings.push(`Java 21+ recommended. Current version: ${javaVersion}`);
        }
      }
    } catch {
      errors.push('Java not found. Install JDK 21+ from https://adoptium.net/');
    }

    const details: JavaToolchainDetails = {
      javaPath,
      javaVersion,
      jdiBridgeDir,
      jdiBridgeStale,
      platform: process.platform,
      arch: process.arch,
      timestamp: new Date().toISOString()
    };
    return {
      valid: errors.length === 0,
      errors,
      warnings,
      details
    };
  }

  /**
   * Doctor row (issue #435): rendered entirely from validate() details — no
   * extra probes (the old doctor-only javac lookup was never rendered and
   * was dropped with the extras mechanism).
   */
  async describeToolchain(validation: FactoryValidationResult): Promise<ToolchainDescription> {
    const details = (validation.details ?? {}) as Partial<JavaToolchainDetails>;
    return {
      runtime: toolchainComponent({ label: 'Java', path: details.javaPath, version: details.javaVersion }),
      backend: toolchainComponent({ label: 'JDI bridge', path: details.jdiBridgeDir })
    };
  }
}
