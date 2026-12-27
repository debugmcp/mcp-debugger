import com.sun.jdi.*;
import com.sun.jdi.connect.*;
import com.sun.jdi.event.*;
import com.sun.jdi.request.*;

import java.io.*;
import java.net.*;
import java.nio.charset.StandardCharsets;
import java.util.*;
import java.util.concurrent.*;
import java.util.concurrent.atomic.*;

/**
 * Minimal DAP server using JDI (Java Debug Interface).
 *
 * Usage:
 *   java JdiDapServer --port <port>
 *
 * Speaks Debug Adapter Protocol over TCP with Content-Length framing.
 * Uses JDI internally to debug a target JVM (attach or launch).
 *
 * Zero external dependencies — JDI ships with every JDK.
 */
public class JdiDapServer {

    // --- DAP sequence counter ---
    private final AtomicInteger seq = new AtomicInteger(1);

    // --- JDI state ---
    private volatile VirtualMachine vm;
    private volatile Process launchedProcess; // non-null only in launch mode

    // --- Debuggee exit tracking (issue #368, launch mode only) ---
    // targetExitCode is stored by a daemon watcher thread the moment the
    // launched process exits; exitedSent guards the single 'exited' emission.
    private volatile Integer targetExitCode = null;
    private volatile boolean exitedSent = false;
    private final Object exitedLock = new Object();

    // --- Frames and variable references (issues #1547, #1295) ---
    // No JDI StackFrame is kept: JDI invalidates every StackFrame of a thread
    // when the thread resumes, and a method call in an evaluation resumes it
    // for the call. A frame id names (thread, index, location, generation)
    // and every read takes the frame from the thread again. A thread's
    // generation moves on each time the bridge resumes it, so an id from an
    // earlier stop is told apart from a current one; ids are never reused.
    private static final class FrameRef {
        final ThreadReference thread;
        final long threadId;
        final int index;
        final Location location;
        final long generation;
        FrameRef(ThreadReference thread, int index, Location location, long generation) {
            this.thread = thread;
            this.threadId = thread.uniqueID();
            this.index = index;
            this.location = location;
            this.generation = generation;
        }
    }
    /** An expandable value, owned by the stop of the thread it was read on. */
    private static final class ObjectRef {
        final ObjectReference object;
        final ThreadReference thread;
        final long threadId;
        final long generation;
        ObjectRef(ObjectReference object, ThreadReference thread, long generation) {
            this.object = object;
            this.thread = thread;
            this.threadId = thread.uniqueID();
            this.generation = generation;
        }
    }
    /** A frame id or variablesReference from a stop the thread has left. */
    private static final class StaleReferenceException extends Exception {
        private static final long serialVersionUID = 1L;
        StaleReferenceException(String message) { super(message); }
    }
    // Scopes and expandable objects share one id sequence; frames have their own.
    private final AtomicInteger nextVarRef = new AtomicInteger(1);
    private final ConcurrentHashMap<Integer, ObjectRef> varRefMap = new ConcurrentHashMap<>();
    private final ConcurrentHashMap<Integer, FrameRef> scopeRefMap = new ConcurrentHashMap<>();
    private final AtomicInteger nextFrameId = new AtomicInteger(1);
    private final ConcurrentHashMap<Integer, FrameRef> frameIdMap = new ConcurrentHashMap<>();
    // Generations: a resume of every thread moves allThreadsGeneration, a
    // resume of one thread moves that thread's entry; both draw on resumeSeq.
    private final AtomicLong resumeSeq = new AtomicLong();
    private volatile long allThreadsGeneration = 0;
    private final ConcurrentHashMap<Long, Long> threadGeneration = new ConcurrentHashMap<>();
    // Ids are minted on the request thread (collectFrames) and retired on the
    // request thread (continue, step, configurationDone, dispose) or on the
    // event thread (a set the bridge does not stop on). refLock makes a mint
    // (generation read, frames read, entries stored) and a retire-then-resume
    // atomic with respect to each other: a thread is never resumed between a
    // mint's read of its generation and the entries that carry it.
    private final Object refLock = new Object();
    // Threads inside an evaluation's method call (request thread). A set that
    // arrives during the call suspends such a thread once; resuming that set
    // lets the call go on, not the thread leave its stop. Only handleEvaluate
    // adds and removes entries, and it never nests on one thread (one request
    // thread), so a set is enough.
    private final Set<Long> invoking = ConcurrentHashMap.newKeySet();

    // --- Breakpoint IDs ---
    private final AtomicInteger nextBreakpointId = new AtomicInteger(1);

    // --- Line breakpoints, by the source they name (issues #1548, #1158) ---
    // A setBreakpoints source names a set of classes: the prepared classes
    // compiled from that file (see LineSource and classOfSource). Every path
    // that binds goes through that one rule: the response, a class load, the
    // VM connecting, a re-send and a hot reload. Guarded by lineBpLock: the
    // request thread and the event thread both change it.
    private final Object lineBpLock = new Object();
    // By the exact DAP source path (or class name), in request order.
    private final Map<String, LineSource> lineSources = new LinkedHashMap<>();
    // The class-prepare watches the sources share, by what each watches
    // ("source:Svc.java", "class:demo.Svc"). A watch lives while a source
    // with breakpoints needs it.
    private final Map<String, ClassPrepareRequest> lineWatches = new HashMap<>();
    // For the stop side: a package-relative source path ("demo/Svc.java") ->
    // the files that breakpoints have named for it, by file identity. A
    // stop answers that file only while exactly one has (issue #1158).
    private final ConcurrentHashMap<String, Map<String, String>> knownSourceFiles = new ConcurrentHashMap<>();
    // Directories a class's source file may be under, and what each
    // source-root-relative path resolved to under them ("" when under none)
    // (issue #1138).
    private final List<String> sourceRoots = new java.util.concurrent.CopyOnWriteArrayList<>();
    // The roots a bare file name (a default-package class) is looked up
    // under: `sourceRoots` without the ancestors the adapter climbed to. A
    // package path under an ancestor is specific; `Util.java` is not.
    private final List<String> defaultPackageRoots = new java.util.concurrent.CopyOnWriteArrayList<>();
    private final ConcurrentHashMap<String, String> resolvedSources = new ConcurrentHashMap<>();

    // --- Function breakpoints (issue #292) ---
    // Records for the current setFunctionBreakpoints generation, in request
    // order. Guarded by fnBpLock: handleSetFunctionBreakpoints runs on the
    // socket-reader thread while deferred binding runs on the jdi-event-loop
    // thread. Each record keeps the id assigned in the response — the client
    // matches function breakpoints by that id alone, so later breakpoint
    // events must reuse it (unlike line breakpoints, which tolerate fresh ids
    // via the client's file/line fallback).
    private final Object fnBpLock = new Object();
    private final List<Map<String, Object>> functionBreakpoints = new ArrayList<>();

    // --- IO ---
    private volatile OutputStream clientOut;
    private volatile boolean running = true;
    private volatile boolean launchSuspended = false; // true if we launched with suspend=y
    private volatile boolean stopOnEntry = true; // whether to stop on entry in launch mode
    private volatile boolean lastStopAllThreads = true; // tracks whether last stop suspended all threads

    // --- Exception stop state (retained for DAP exceptionInfo) ---
    // Written by the JDI event-loop thread, read by the socket-reader thread.
    // A single volatile reference to an immutable tuple avoids torn reads.
    private static final class ExceptionStop {
        final ObjectReference exception;
        final long threadId;
        final boolean caught; // catchLocation != null
        ExceptionStop(ObjectReference exception, long threadId, boolean caught) {
            this.exception = exception;
            this.threadId = threadId;
            this.caught = caught;
        }
    }
    private volatile ExceptionStop lastException;

    // --- Logging ---
    private static boolean debug = false;

    // --- Orphan-reap markers (stamped onto launched JVM command lines) ---
    // ownerPid identifies the mcp-debugger main process so a future startup can
    // detect a leaked JVM (owner dead) and reap it. sessionTag is informational —
    // a UUID for log correlation. Both are emitted as -D system properties on
    // the spawned JVM, visible to /proc, ps, and Win32_Process.
    private static long ownerPid = -1;
    private static String sessionTag = "";

    public static void main(String[] args) throws Exception {
        int port = 0;
        for (int i = 0; i < args.length; i++) {
            if ("--port".equals(args[i]) && i + 1 < args.length) {
                port = Integer.parseInt(args[i + 1]);
                i++;
            } else if ("--debug".equals(args[i])) {
                debug = true;
            } else if ("--owner-pid".equals(args[i]) && i + 1 < args.length) {
                try {
                    ownerPid = Long.parseLong(args[i + 1]);
                } catch (NumberFormatException e) { /* ignore malformed pid */ }
                i++;
            } else if ("--session-tag".equals(args[i]) && i + 1 < args.length) {
                sessionTag = args[i + 1];
                i++;
            }
        }
        if (port == 0) {
            System.err.println("Usage: java JdiDapServer --port <port> [--owner-pid <pid>] [--session-tag <tag>]");
            System.exit(1);
        }
        if (sessionTag.isEmpty()) {
            sessionTag = java.util.UUID.randomUUID().toString();
        }

        final JdiDapServer server = new JdiDapServer();

        // SIGTERM / Process.destroy / console-close path: the launched debuggee
        // JVM must still be killed even if we don't process the DAP disconnect.
        // (SIGKILL / Process.destroyForcibly skips this hook — that's what the
        // Node-side orphan reaper covers on next startup.)
        Runtime.getRuntime().addShutdownHook(new Thread(() -> {
            try {
                server.cleanup();
            } catch (Throwable t) {
                // Shutdown hooks must not throw.
            }
        }, "mcp-debugger-jdi-cleanup"));

        server.run(port);
    }

    private void run(int port) throws Exception {
        try (ServerSocket serverSocket = new ServerSocket(port, 1, InetAddress.getLoopbackAddress())) {
            log("JdiDapServer listening on port " + port);
            Socket client = serverSocket.accept();
            log("Client connected");

            try {
                InputStream in = client.getInputStream();
                clientOut = client.getOutputStream();

                // Read DAP messages
                while (running) {
                    Map<String, Object> msg = readDapMessage(in);
                    if (msg == null) {
                        log("Client disconnected (EOF)");
                        break;
                    }
                    handleMessage(msg);
                }
            } finally {
                client.close();
            }
        } catch (SocketException e) {
            if (running) log("Socket error: " + e.getMessage());
        } finally {
            cleanup();
        }
    }

    // ========== DAP Transport ==========

    private Map<String, Object> readDapMessage(InputStream in) throws IOException {
        // Read Content-Length header
        String line;
        int contentLength = -1;
        while ((line = readLine(in)) != null) {
            if (line.isEmpty()) break; // empty line separates header from body
            if (line.startsWith("Content-Length:")) {
                contentLength = Integer.parseInt(line.substring(15).trim());
            }
        }
        if (contentLength < 0) return null;

        // Read body
        byte[] body = new byte[contentLength];
        int read = 0;
        while (read < contentLength) {
            int n = in.read(body, read, contentLength - read);
            if (n < 0) return null;
            read += n;
        }

        String json = new String(body, StandardCharsets.UTF_8);
        logVerbose("<<< " + json);
        return parseJson(json);
    }

    private String readLine(InputStream in) throws IOException {
        StringBuilder sb = new StringBuilder();
        int c;
        while ((c = in.read()) >= 0) {
            if (c == '\r') {
                int next = in.read();
                if (next == '\n') break;
                sb.append((char) c);
                if (next >= 0) sb.append((char) next);
            } else if (c == '\n') {
                break;
            } else {
                sb.append((char) c);
            }
        }
        if (c < 0 && sb.length() == 0) return null;
        return sb.toString();
    }

    private synchronized void sendDapMessage(Map<String, Object> msg) {
        try {
            if (clientOut == null) return;
            String json = toJson(msg);
            byte[] bytes = json.getBytes(StandardCharsets.UTF_8);
            String header = "Content-Length: " + bytes.length + "\r\n\r\n";
            clientOut.write(header.getBytes(StandardCharsets.UTF_8));
            clientOut.write(bytes);
            clientOut.flush();
            logVerbose(">>> " + json);
        } catch (IOException e) {
            log("Send error: " + e.getMessage());
        }
    }

    // ========== Message Handling ==========

    private void handleMessage(Map<String, Object> msg) {
        String type = str(msg, "type");
        if (!"request".equals(type)) return;

        String command = str(msg, "command");
        int reqSeq = intVal(msg, "seq");
        Map<String, Object> args = map(msg, "arguments");
        if (args == null) args = new HashMap<>();

        try {
            switch (command) {
                case "initialize": handleInitialize(reqSeq, args); break;
                case "attach": handleAttach(reqSeq, args); break;
                case "launch": handleLaunch(reqSeq, args); break;
                case "setBreakpoints": handleSetBreakpoints(reqSeq, args); break;
                case "setFunctionBreakpoints": handleSetFunctionBreakpoints(reqSeq, args); break;
                case "configurationDone": handleConfigurationDone(reqSeq, args); break;
                case "threads": handleThreads(reqSeq, args); break;
                case "stackTrace": handleStackTrace(reqSeq, args); break;
                case "scopes": handleScopes(reqSeq, args); break;
                case "variables": handleVariables(reqSeq, args); break;
                case "continue": handleContinue(reqSeq, args); break;
                case "pause": handlePause(reqSeq, args); break;
                case "next": handleStep(reqSeq, args, StepRequest.STEP_OVER); break;
                case "stepIn": handleStep(reqSeq, args, StepRequest.STEP_INTO); break;
                case "stepOut": handleStep(reqSeq, args, StepRequest.STEP_OUT); break;
                case "disconnect": handleDisconnect(reqSeq, args); break;
                case "terminate": handleTerminate(reqSeq, args); break;
                case "evaluate": handleEvaluate(reqSeq, args); break;
                case "setExceptionBreakpoints": handleSetExceptionBreakpoints(reqSeq, args); break;
                case "exceptionInfo": handleExceptionInfo(reqSeq, args); break;
                case "source": sendResponse(reqSeq, command, true, mapOf("content", "")); break;
                case "redefineClasses": handleRedefineClasses(reqSeq, args); break;
                case "jdiBreakpointState":
                    // A test probe: the line-breakpoint requests and watches
                    // the bridge holds in the VM. Answered only under --debug.
                    if (!debug) {
                        sendErrorResponse(reqSeq, command, "Unsupported command: " + command);
                        break;
                    }
                    handleBreakpointState(reqSeq);
                    break;
                default:
                    log("Unhandled command: " + command);
                    sendErrorResponse(reqSeq, command, "Unsupported command: " + command);
                    break;
            }
        } catch (Exception e) {
            log("Error handling " + command + ": " + e.getMessage());
            sendErrorResponse(reqSeq, command, e.getMessage());
        }
    }

    // ========== DAP Handlers ==========

    private void handleInitialize(int reqSeq, Map<String, Object> args) {
        Map<String, Object> caps = new HashMap<>();
        caps.put("supportsConfigurationDoneRequest", true);
        caps.put("supportsFunctionBreakpoints", true);
        caps.put("supportsConditionalBreakpoints", true);
        caps.put("supportsEvaluateForHovers", true);
        caps.put("supportsSetVariable", false);
        caps.put("supportsStepInTargetsRequest", false);
        caps.put("supportsCompletionsRequest", false);
        caps.put("supportsTerminateRequest", true);
        caps.put("supportsDelayedStackTraceLoading", false);
        caps.put("supportsExceptionInfoRequest", true);
        caps.put("supportsHitConditionalBreakpoints", false);
        caps.put("supportsLogPoints", false);
        // Must mirror the metadata in java-debug-adapter.ts getCapabilities():
        // handleSetExceptionBreakpoints honors exactly these two filter ids.
        List<Map<String, Object>> exFilters = new ArrayList<>();
        Map<String, Object> caughtFilter = new HashMap<>();
        caughtFilter.put("filter", "caught");
        caughtFilter.put("label", "Caught Exceptions");
        caughtFilter.put("description", "Break on caught exceptions");
        caughtFilter.put("default", false);
        caughtFilter.put("supportsCondition", false);
        exFilters.add(caughtFilter);
        Map<String, Object> uncaughtFilter = new HashMap<>();
        uncaughtFilter.put("filter", "uncaught");
        uncaughtFilter.put("label", "Uncaught Exceptions");
        uncaughtFilter.put("description", "Break on uncaught exceptions");
        uncaughtFilter.put("default", true);
        uncaughtFilter.put("supportsCondition", false);
        exFilters.add(uncaughtFilter);
        caps.put("exceptionBreakpointFilters", exFilters);
        sendResponse(reqSeq, "initialize", true, caps);
        sendEvent("initialized", new HashMap<>());
    }

    private void handleAttach(int reqSeq, Map<String, Object> args) throws Exception {
        readSourceRoots(args);
        String host = strOr(args, "host", strOr(args, "hostName", "localhost"));
        int port = intVal(args, "port");
        if (port == 0) {
            sendErrorResponse(reqSeq, "attach", "Port is required for attach");
            return;
        }

        log("Attaching to " + host + ":" + port);
        AttachingConnector connector = findAttachConnector();
        Map<String, Connector.Argument> connArgs = connector.defaultArguments();
        connArgs.get("hostname").setValue(host);
        connArgs.get("port").setValue(String.valueOf(port));

        vm = connector.attach(connArgs);
        log("Attached to VM: " + vm.description());

        boolean suspend = boolVal(args, "stopOnEntry", false);
        if (suspend) {
            vm.suspend();
            log("VM suspended (stopOnEntry=true)");
        }

        startEventLoop();
        registerPendingBreakpoints();
        registerPendingFunctionBreakpoints();
        sendResponse(reqSeq, "attach", true, new HashMap<>());
    }

    private void handleLaunch(int reqSeq, Map<String, Object> args) throws Exception {
        readSourceRoots(args);
        String mainClass = str(args, "mainClass");
        if (mainClass == null || mainClass.isEmpty()) {
            sendErrorResponse(reqSeq, "launch", "mainClass is required");
            return;
        }

        String classpath = strOr(args, "classpath", ".");
        this.stopOnEntry = boolVal(args, "stopOnEntry", true);

        // Fresh exit tracking per launch (issue #368) — defensive in case a
        // bridge process ever services more than one launch.
        this.targetExitCode = null;
        this.exitedSent = false;

        // Find a free port for JDWP
        int jdwpPort;
        try (ServerSocket ss = new ServerSocket(0, 1, InetAddress.getLoopbackAddress())) {
            jdwpPort = ss.getLocalPort();
        }

        // Build java command
        String javaCmd = strOr(args, "javaPath", findJava());
        List<String> cmdList = new ArrayList<>();
        cmdList.add(javaCmd);
        cmdList.add("-agentlib:jdwp=transport=dt_socket,server=y,suspend=y,address=127.0.0.1:" + jdwpPort);

        // Add VM args if provided
        String vmArgs = str(args, "vmArgs");
        if (vmArgs != null && !vmArgs.isEmpty()) {
            for (String arg : vmArgs.split("\\s+")) {
                if (!arg.isEmpty()) cmdList.add(arg);
            }
        }

        cmdList.add("-cp");
        cmdList.add(classpath);
        cmdList.add(mainClass);

        // Add program args if provided
        Object progArgs = args.get("args");
        if (progArgs instanceof List) {
            for (Object a : (List<?>) progArgs) {
                cmdList.add(String.valueOf(a));
            }
        }

        // Stamp the spawned JVM with -D markers so a future mcp-debugger startup
        // can identify orphans from this run (owner_pid dead) and reap them.
        // Inserted immediately after the java executable so they're picked up
        // by the JVM as system properties (and visible in cmdline scans).
        List<String> taggedCmd = new ArrayList<>(cmdList.size() + 3);
        taggedCmd.add(cmdList.get(0));
        taggedCmd.add("-Dmcp.debugger.jvm=true");
        if (ownerPid > 0) {
            taggedCmd.add("-Dmcp.debugger.owner_pid=" + ownerPid);
        }
        taggedCmd.add("-Dmcp.debugger.session_tag=" + sessionTag);
        taggedCmd.addAll(cmdList.subList(1, cmdList.size()));

        log("Launching: " + String.join(" ", taggedCmd));
        ProcessBuilder pb = new ProcessBuilder(taggedCmd);
        pb.redirectErrorStream(false);

        // Apply the launch config's cwd and env to the debuggee (issue #642).
        // Both were accepted and forwarded by the adapter but never read here,
        // so the debuggee silently inherited the bridge JVM's directory and
        // environment. A JSON null env value removes the variable.
        String cwd = str(args, "cwd");
        if (cwd != null && !cwd.isEmpty()) {
            File cwdDir = new File(cwd);
            if (!cwdDir.isDirectory()) {
                sendErrorResponse(reqSeq, "launch", "cwd is not a directory: " + cwd);
                return;
            }
            pb.directory(cwdDir);
        }
        Map<String, Object> env = map(args, "env");
        if (env != null) {
            Map<String, String> pbEnv = pb.environment();
            for (Map.Entry<String, Object> e : env.entrySet()) {
                if (e.getValue() == null) {
                    pbEnv.remove(e.getKey());
                } else {
                    pbEnv.put(e.getKey(), String.valueOf(e.getValue()));
                }
            }
        }

        launchedProcess = pb.start();

        // Issue #368: watch for debuggee exit so the real exit code is on hand
        // when VMDeath/VMDisconnect arrives (never fabricated — see
        // maybeSendExitedEvent).
        final Process watchedProcess = launchedProcess;
        Thread exitWatcher = new Thread(() -> {
            try {
                targetExitCode = watchedProcess.waitFor();
            } catch (InterruptedException e) { /* shutting down */ }
        }, "target-exit-watcher");
        exitWatcher.setDaemon(true);
        exitWatcher.start();

        // Read stderr to find JDWP listen port (and forward output)
        Thread stderrThread = new Thread(() -> {
            try (BufferedReader br = new BufferedReader(new InputStreamReader(launchedProcess.getErrorStream()))) {
                String line;
                while ((line = br.readLine()) != null) {
                    log("[target stderr] " + line);
                    sendOutputEvent("stderr", line + "\n");
                }
            } catch (IOException e) { /* ignore */ }
        }, "target-stderr");
        stderrThread.setDaemon(true);
        stderrThread.start();

        // Forward stdout
        Thread stdoutThread = new Thread(() -> {
            try (BufferedReader br = new BufferedReader(new InputStreamReader(launchedProcess.getInputStream()))) {
                String line;
                while ((line = br.readLine()) != null) {
                    sendOutputEvent("stdout", line + "\n");
                }
            } catch (IOException e) { /* ignore */ }
        }, "target-stdout");
        stdoutThread.setDaemon(true);
        stdoutThread.start();

        // Wait briefly for JDWP to start, then attach
        Thread.sleep(500);

        // Attach via JDI
        AttachingConnector connector = findAttachConnector();
        Map<String, Connector.Argument> connArgs = connector.defaultArguments();
        connArgs.get("hostname").setValue("127.0.0.1");
        connArgs.get("port").setValue(String.valueOf(jdwpPort));

        // Retry attach for up to 10 seconds
        long deadline = System.currentTimeMillis() + 10000;
        while (true) {
            try {
                vm = connector.attach(connArgs);
                break;
            } catch (IOException e) {
                if (System.currentTimeMillis() > deadline) throw e;
                Thread.sleep(200);
            }
        }

        log("Attached to launched VM on port " + jdwpPort);
        launchSuspended = true;

        startEventLoop();
        registerPendingBreakpoints();
        registerPendingFunctionBreakpoints();

        // If stopOnEntry: VM is already suspended from suspend=y
        // We'll send stopped event after configurationDone

        sendResponse(reqSeq, "launch", true, new HashMap<>());
    }

    // ========== Line breakpoints: which classes a source names (issues #1548, #1158) ==========

    /** One line breakpoint of a setBreakpoints request. Its id is the one the response gave, for every later event. */
    private static final class LineBp {
        final int id;
        final int line;
        final String condition;
        final String suspendPolicy;
        // The requests planted for it: one per class of its file with code at its line.
        final Map<ReferenceType, BreakpointRequest> planted = new LinkedHashMap<>();
        // What the client was last told (verified, line, message), so a
        // change is reported once and an unchanged state not at all.
        String reported;

        LineBp(int id, int line, String condition, String suspendPolicy) {
            this.id = id;
            this.line = line;
            this.condition = condition;
            this.suspendPolicy = suspendPolicy;
        }
    }

    /**
     * The source one setBreakpoints request names, and what identifies its
     * classes. A path names a file; the file's key is the package it declares
     * plus its name ("demo/Svc.java"), which is Java's own rule. A class
     * compiled from it carries the same key: its package plus its SourceFile
     * attribute (what JDI's sourcePaths("Java") holds). Nested, inner, local
     * and anonymous classes and secondary top-level classes all carry the
     * file's SourceFile; a class whose own name merely contains a '$' carries
     * its own file's.
     */
    private static final class LineSource {
        final String request;      // the DAP source path, or class name, as sent
        final String className;    // a class-name request ("demo.Svc"); null for a path
        final String normalPath;   // a path with '/' separators; null for a class name
        final String fileName;     // the path's last segment ("Svc.java")
        final String declaredKey;  // "demo/Svc.java", or null when the file's package is not known
        final String unread;       // why declaredKey is null, for a path
        final String identity;     // which file this is: its canonical path when readable
        // A class-name request: the keys of the loaded classes of that name.
        final Set<String> classKeys = new LinkedHashSet<>();
        final List<LineBp> bps = new ArrayList<>();
        // The prepared classes of this source, as last bound.
        final Set<ReferenceType> types = new LinkedHashSet<>();
        // Another file that names the same package-relative path, when one does.
        String contestedBy;
        // The package-relative paths this source told the stop side about.
        final Set<String> remembered = new LinkedHashSet<>();
        // A class-name request with no dot: loaded classes of that simple name in a package.
        final List<String> simpleNameMatches = new ArrayList<>();

        LineSource(String request, String className, String normalPath, String fileName,
                   String declaredKey, String unread, String identity) {
            this.request = request;
            this.className = className;
            this.normalPath = normalPath;
            this.fileName = fileName;
            this.declaredKey = declaredKey;
            this.unread = unread;
            this.identity = identity;
        }
    }

    private static LineSource newLineSource(String request) {
        if (isJavaFqcn(request)) {
            return new LineSource(request, request, null, null, null, null, null);
        }
        String normal = request.replace('\\', '/');
        String fileName = normal.substring(normal.lastIndexOf('/') + 1);
        File file = new File(request);
        String[] why = new String[1];
        String pkg = file.isFile() ? readDeclaredPackage(file, why) : null;
        if (pkg == null) {
            String unread = why[0] != null ? why[0] : "could not be read";
            return new LineSource(request, null, normal, fileName, null, unread, normal);
        }
        // The file's own name as the file system spells it: on a file system
        // that ignores case, `svc.java` opens Svc.java, whose classes say Svc.java.
        String identity = file.getAbsolutePath();
        String name = fileName;
        try {
            File canonical = file.getCanonicalFile();
            identity = canonical.getPath();
            name = canonical.getName();
        } catch (IOException e) {
            // Keep the name as given.
        }
        String key = (pkg.isEmpty() ? "" : pkg.replace('.', '/') + "/") + name;
        return new LineSource(request, null, normal, fileName, key, null, identity);
    }

    /**
     * The package a Java source file declares ("" for the default package),
     * read from its head: an optional UTF-8 byte order mark, white space,
     * comments and annotations, then `package a.b.c;`. Null when it cannot be
     * told, with the reason in why[0]: the file cannot be read, or its head
     * holds what this reader does not parse (a \\u escape, an unclosed
     * comment or annotation).
     */
    static String readDeclaredPackage(File file, String[] why) {
        byte[] head;
        try (InputStream in = new FileInputStream(file)) {
            head = in.readNBytes(256 * 1024);
        } catch (IOException | SecurityException e) {
            why[0] = "could not be read";
            return null;
        }
        String text = new String(head, StandardCharsets.UTF_8);
        int i = text.startsWith("\uFEFF") ? 1 : 0;
        int n = text.length();
        while (true) {
            i = skipBlank(text, i);
            if (i < 0) {
                why[0] = "has a package declaration the bridge does not read (an unclosed comment before it)";
                return null;
            }
            if (i >= n) return "";
            char c = text.charAt(i);
            if (c == '@') {
                int at = skipBlank(text, i + 1);
                int end = at < 0 ? -1 : skipQualifiedName(text, at);
                if (end < 0 || end == at) {
                    why[0] = "has a package declaration the bridge does not read (an annotation it cannot follow)";
                    return null;
                }
                // `@interface`: a declaration, so no package came first.
                if (text.startsWith("interface", at) && end == at + "interface".length()) return "";
                i = skipBlank(text, end);
                if (i >= 0 && i < n && text.charAt(i) == '(') {
                    i = skipParenthesized(text, i);
                }
                if (i < 0) {
                    why[0] = "has a package declaration the bridge does not read (an annotation it cannot follow)";
                    return null;
                }
                continue;
            }
            if (Character.isJavaIdentifierStart(c)) {
                int end = i;
                while (end < n && Character.isJavaIdentifierPart(text.charAt(end))) end++;
                if (!text.substring(i, end).equals("package")) return "";
                StringBuilder name = new StringBuilder();
                int j = end;
                while (true) {
                    j = skipBlank(text, j);
                    if (j < 0 || j >= n || !Character.isJavaIdentifierStart(text.charAt(j))) break;
                    int k = j;
                    while (k < n && Character.isJavaIdentifierPart(text.charAt(k))) k++;
                    name.append(text, j, k);
                    j = skipBlank(text, k);
                    if (j >= 0 && j < n && text.charAt(j) == '.') {
                        name.append('.');
                        j++;
                        continue;
                    }
                    if (j >= 0 && j < n && text.charAt(j) == ';') return name.toString();
                    break;
                }
                why[0] = "has a package declaration the bridge does not read";
                return null;
            }
            why[0] = c == '\\'
                ? "has a package declaration the bridge does not read (a \\u escape before or in it)"
                : "has a package declaration the bridge does not read";
            return null;
        }
    }

    /** Past white space and comments from i; -1 inside an unclosed comment. */
    private static int skipBlank(String text, int i) {
        int n = text.length();
        while (i < n) {
            char c = text.charAt(i);
            if (Character.isWhitespace(c)) {
                i++;
            } else if (text.startsWith("//", i)) {
                int eol = text.indexOf('\n', i);
                i = eol < 0 ? n : eol + 1;
            } else if (text.startsWith("/*", i)) {
                int close = text.indexOf("*/", i + 2);
                if (close < 0) return -1;
                i = close + 2;
            } else {
                break;
            }
        }
        return i;
    }

    /** Past `a.b.C` from i (blanks allowed around dots); i itself when no name starts there, -1 inside an unclosed comment. */
    private static int skipQualifiedName(String text, int i) {
        int n = text.length();
        int end = i;
        while (true) {
            if (i >= n || !Character.isJavaIdentifierStart(text.charAt(i))) return end;
            while (i < n && Character.isJavaIdentifierPart(text.charAt(i))) i++;
            end = i;
            int next = skipBlank(text, i);
            if (next < 0) return -1;
            if (next < n && text.charAt(next) == '.') {
                i = skipBlank(text, next + 1);
                if (i < 0) return -1;
                continue;
            }
            return end;
        }
    }

    /** Past a balanced ( ... ) from its '(' at i, over string and char literals and comments; -1 when it does not close. */
    private static int skipParenthesized(String text, int i) {
        int n = text.length();
        int depth = 0;
        while (i < n) {
            char c = text.charAt(i);
            if (c == '"' || c == '\'') {
                if (text.startsWith("\"\"\"", i)) {
                    int close = text.indexOf("\"\"\"", i + 3);
                    if (close < 0) return -1;
                    i = close + 3;
                    continue;
                }
                int j = i + 1;
                while (j < n && text.charAt(j) != c) {
                    if (text.charAt(j) == '\\') j++;
                    if (j < n && text.charAt(j) == '\n') return -1;
                    j++;
                }
                if (j >= n) return -1;
                i = j + 1;
            } else if (text.startsWith("//", i) || text.startsWith("/*", i)) {
                i = skipBlank(text, i);
                if (i < 0) return -1;
            } else {
                if (c == '(') depth++;
                if (c == ')' && --depth == 0) return i + 1;
                i++;
            }
        }
        return -1;
    }

    /**
     * The package-relative path of the file a class was compiled from
     * ("demo/Svc.java"): its package and its SourceFile attribute, which is
     * what JDI's sourcePaths("Java") holds, with '/' separators. Null when
     * the class carries no SourceFile (javac -g:none or -g:lines).
     */
    private static String sourceKeyOf(ReferenceType rt) {
        try {
            String name = rt.name();
            int dot = name.lastIndexOf('.');
            return (dot >= 0 ? name.substring(0, dot + 1).replace('.', '/') : "") + rt.sourceName();
        } catch (AbsentInformationException | ObjectCollectedException e) {
            return null;
        }
    }

    /** "demo.Svc" -> "demo/Svc.java": the file a top-level class is conventionally in. */
    private static String conventionalKeyOf(String className) {
        return className.replace('.', '/') + ".java";
    }

    /** "demo/Svc.java" -> "demo.Svc": the class a file is named after. */
    private static String primaryClassOf(String key) {
        int dot = key.lastIndexOf('.');
        int slash = key.lastIndexOf('/');
        String stem = dot > slash ? key.substring(0, dot) : key;
        return stem.replace('/', '.');
    }

    /** Whether `path` ends with `key` on a path-segment boundary. Case counts. */
    private static boolean endsWithSegments(String path, String key) {
        if (!path.endsWith(key)) return false;
        int start = path.length() - key.length();
        return start == 0 || path.charAt(start - 1) == '/';
    }

    /**
     * A class with no SourceFile attribute has no source identity but its
     * name: the class the file is named after, or one nested in it that
     * carries line numbers (javac -g:lines). Hidden classes (a lambda's,
     * with a '/' in the name) are not taken.
     */
    private static boolean isClassOfFileByName(String key, ReferenceType rt) {
        String primary = primaryClassOf(key);
        String name = rt.name();
        if (name.equals(primary)) return true;
        if (!name.startsWith(primary + "$") || name.indexOf('/') >= 0) return false;
        try {
            return !rt.allLineLocations().isEmpty();
        } catch (AbsentInformationException e) {
            return false;
        }
    }

    /**
     * Is `rt` a class of `src`'s file? TRUE or FALSE, or the request of
     * another file that names the same package-relative path: then JDI cannot
     * tell which of the two files the class was compiled from, and neither
     * file's breakpoints are set on it.
     */
    private Object classOfSource(LineSource src, ReferenceType rt, String key) {
        if (src.className != null) {
            String name = rt.name();
            if (name.equals(src.className)) return Boolean.TRUE;
            if (key == null) return Boolean.FALSE;
            if (!src.classKeys.isEmpty()) return src.classKeys.contains(key);
            // The named class has not loaded yet. A class named inside it
            // belongs when its source file is the one the named class's own
            // name gives (demo/Svc.java for demo.Svc): a nested class carries
            // its outer class's file, a `$` name with a file of its own does
            // not. Once the named class loads, its own file decides.
            return name.startsWith(src.className + "$") && key.equals(conventionalKeyOf(src.className));
        }
        String claimed;
        if (key != null) {
            boolean same = src.declaredKey != null ? key.equals(src.declaredKey) : endsWithSegments(src.normalPath, key);
            if (!same) return Boolean.FALSE;
            claimed = key;
        } else {
            if (src.declaredKey == null || !isClassOfFileByName(src.declaredKey, rt)) return Boolean.FALSE;
            claimed = src.declaredKey;
        }
        String other = otherFileNaming(src, claimed);
        return other != null ? other : Boolean.TRUE;
    }

    /** Another path source, of another file, that names `key`; null when none does. */
    private String otherFileNaming(LineSource src, String key) {
        for (LineSource other : lineSources.values()) {
            if (other == src || other.className != null || Objects.equals(other.identity, src.identity)) continue;
            boolean names = other.declaredKey != null ? other.declaredKey.equals(key) : endsWithSegments(other.normalPath, key);
            if (names) return other.request;
        }
        return null;
    }

    private List<ReferenceType> preparedClasses() {
        List<ReferenceType> out = new ArrayList<>();
        for (ReferenceType rt : vm.allClasses()) {
            if (rt instanceof ArrayType) continue;
            try {
                if (rt.isPrepared()) out.add(rt);
            } catch (ObjectCollectedException e) {
                // Unloaded meanwhile.
            }
        }
        return out;
    }

    /**
     * Bring every source's requests in line with the classes prepared now:
     * the watches first, so a class prepared during the scan is caught by
     * one or the other (planting is idempotent). Caller holds lineBpLock.
     */
    private void rebindAll() {
        if (vm == null) return;
        reconcileWatches();
        List<ReferenceType> loaded = preparedClasses();
        Map<ReferenceType, String> keys = new HashMap<>();
        for (ReferenceType rt : loaded) keys.put(rt, sourceKeyOf(rt));
        boolean learnt = false;
        for (LineSource src : lineSources.values()) {
            if (src.className == null) continue;
            for (ReferenceType rt : loaded) {
                String key = keys.get(rt);
                if (key != null && rt.name().equals(src.className) && src.classKeys.add(key)) learnt = true;
            }
        }
        if (learnt) reconcileWatches();
        for (LineSource src : lineSources.values()) {
            if (src.className == null || src.className.indexOf('.') >= 0) continue;
            src.simpleNameMatches.clear();
            for (ReferenceType rt : loaded) {
                if (rt.name().endsWith("." + src.className) && src.simpleNameMatches.size() < 3) {
                    src.simpleNameMatches.add(rt.name());
                }
            }
        }
        for (LineSource src : lineSources.values()) {
            Set<ReferenceType> before = new HashSet<>(src.types);
            src.types.clear();
            src.contestedBy = null;
            for (ReferenceType rt : loaded) {
                consider(src, rt, keys.get(rt), false, before);
            }
            for (LineBp bp : src.bps) {
                Iterator<Map.Entry<ReferenceType, BreakpointRequest>> it = bp.planted.entrySet().iterator();
                while (it.hasNext()) {
                    Map.Entry<ReferenceType, BreakpointRequest> e = it.next();
                    if (!src.types.contains(e.getKey())) {
                        deleteQuietly(e.getValue());
                        it.remove();
                    }
                }
            }
            for (ReferenceType rt : src.types) {
                for (LineBp bp : src.bps) plant(src, bp, rt);
            }
        }
    }

    /**
     * Take `rt` into `src` when it is a class of its file, and (when `plant`)
     * set src's breakpoints on it. `before`: the classes src held before a
     * rebind, which have taught their source root already. Caller holds lineBpLock.
     * @return the number of requests created on `rt`
     */
    private int consider(LineSource src, ReferenceType rt, String key, boolean plant, Set<ReferenceType> before) {
        Object verdict;
        try {
            verdict = classOfSource(src, rt, key);
        } catch (ObjectCollectedException e) {
            return 0;
        }
        if (verdict instanceof String) {
            src.contestedBy = (String) verdict;
            return 0;
        }
        if (!Boolean.TRUE.equals(verdict)) return 0;
        // A class new to the source shows where its source tree starts.
        if (src.types.add(rt) && src.className == null && (before == null || !before.contains(rt))) {
            learnSourceRoot(rt, src.request);
            if (key != null) rememberSourceFile(key, src);
        }
        int planted = 0;
        if (plant) {
            for (LineBp bp : src.bps) {
                if (plant(src, bp, rt)) planted++;
            }
        }
        return planted;
    }

    /** A class was prepared, or redefined: bind it wherever it belongs. Caller holds lineBpLock. */
    private int bindPrepared(ReferenceType rt) {
        if (vm == null || lineSources.isEmpty()) return 0;
        String key = sourceKeyOf(rt);
        boolean learnt = false;
        for (LineSource src : lineSources.values()) {
            // The class a class-name request names: its file is now known,
            // and every loaded class of that file is bound below.
            if (src.className != null && key != null && rt.name().equals(src.className) && !src.classKeys.contains(key)) {
                learnt = true;
            }
        }
        if (learnt) {
            int before = countPlanted(rt);
            rebindAll();
            return countPlanted(rt) - before;
        }
        int planted = 0;
        for (LineSource src : lineSources.values()) {
            planted += consider(src, rt, key, true, null);
        }
        return planted;
    }

    private int countPlanted(ReferenceType rt) {
        int n = 0;
        for (LineSource src : lineSources.values()) {
            for (LineBp bp : src.bps) {
                if (bp.planted.containsKey(rt)) n++;
            }
        }
        return n;
    }

    /**
     * Set `bp` on `rt` when `rt` has code at its line and holds no request
     * for it yet: the same class found twice (two watches in one event set,
     * a scan and an event, a re-send) gets one request.
     */
    private boolean plant(LineSource src, LineBp bp, ReferenceType rt) {
        if (bp.planted.containsKey(rt)) return false;
        List<Location> locs;
        try {
            locs = rt.locationsOfLine(bp.line);
        } catch (AbsentInformationException | ObjectCollectedException e) {
            return false;
        }
        if (locs.isEmpty()) return false;
        EventRequestManager erm = vm.eventRequestManager();
        BreakpointRequest bpr = erm.createBreakpointRequest(locs.get(0));
        if (bp.condition != null && !bp.condition.isEmpty()) {
            // JDI has no conditional breakpoints: the event loop evaluates it on hit.
            bpr.putProperty("condition", bp.condition);
        }
        bpr.putProperty("jdi-bp-source", src.request);
        bpr.putProperty("jdi-bp-id", bp.id);
        // "thread" = only suspend the event thread; default = suspend all threads
        if ("thread".equals(bp.suspendPolicy)) {
            bpr.setSuspendPolicy(EventRequest.SUSPEND_EVENT_THREAD);
        } else {
            bpr.setSuspendPolicy(EventRequest.SUSPEND_ALL);
        }
        bpr.enable();
        bp.planted.put(rt, bpr);
        log("Breakpoint set at " + rt.name() + ":" + bp.line + " for " + src.request);
        return true;
    }

    private void deleteQuietly(EventRequest request) {
        try {
            vm.eventRequestManager().deleteEventRequest(request);
        } catch (RuntimeException e) {
            // Already gone (a redefinition or the VM leaving).
        }
    }

    private void unplantAll(LineSource src) {
        for (LineBp bp : src.bps) {
            for (BreakpointRequest request : bp.planted.values()) deleteQuietly(request);
            bp.planted.clear();
        }
    }

    /** What `src` needs watched for classes of its file still to load. */
    private static Set<String> watchesFor(LineSource src) {
        Set<String> out = new LinkedHashSet<>();
        if (src.className != null) {
            out.add("class:" + src.className);
            out.add("class:" + src.className + "$*");
            for (String key : src.classKeys) out.add("source:" + key.substring(key.lastIndexOf('/') + 1));
            return out;
        }
        out.add("source:" + (src.declaredKey != null ? src.declaredKey.substring(src.declaredKey.lastIndexOf('/') + 1) : src.fileName));
        if (src.declaredKey != null) {
            // A class without a SourceFile attribute is known by its name only.
            String primary = primaryClassOf(src.declaredKey);
            out.add("class:" + primary);
            out.add("class:" + primary + "$*");
        }
        return out;
    }

    /**
     * Create the watches the sources need and release the ones none needs
     * any more. Watches suspend all threads, as before, so a class's
     * breakpoints are set before its first line runs. Caller holds lineBpLock.
     */
    private void reconcileWatches() {
        if (vm == null) return;
        Set<String> wanted = new LinkedHashSet<>();
        for (LineSource src : lineSources.values()) wanted.addAll(watchesFor(src));
        Iterator<Map.Entry<String, ClassPrepareRequest>> it = lineWatches.entrySet().iterator();
        while (it.hasNext()) {
            Map.Entry<String, ClassPrepareRequest> e = it.next();
            if (!wanted.contains(e.getKey())) {
                deleteQuietly(e.getValue());
                it.remove();
                log("Released class-prepare watch " + e.getKey());
            }
        }
        EventRequestManager erm = vm.eventRequestManager();
        for (String watch : wanted) {
            if (lineWatches.containsKey(watch)) continue;
            ClassPrepareRequest cpr = erm.createClassPrepareRequest();
            String pattern = watch.substring(watch.indexOf(':') + 1);
            if (watch.startsWith("class:")) {
                cpr.addClassFilter(pattern);
            } else if (vm.canUseSourceNameFilters()) {
                cpr.addSourceNameFilter(pattern);
            } else {
                // No source-name filter on this VM: every class load outside
                // the JDK is checked against the sources.
                for (String jdk : new String[] {"java.*", "javax.*", "sun.*", "jdk.*", "com.sun.*"}) {
                    cpr.addClassExclusionFilter(jdk);
                }
            }
            cpr.putProperty("jdi-bp-watch", watch);
            cpr.setSuspendPolicy(EventRequest.SUSPEND_ALL);
            cpr.enable();
            lineWatches.put(watch, cpr);
            log("Registered class-prepare watch " + watch);
        }
    }

    /** The answer for one breakpoint, from what is planted now. Caller holds lineBpLock. */
    private Map<String, Object> describe(LineSource src, LineBp bp) {
        Map<String, Object> out = new HashMap<>();
        out.put("id", bp.id);
        out.put("source", mapOf("path", src.request));
        if (!bp.planted.isEmpty()) {
            out.put("verified", true);
            int line = bp.line;
            try {
                line = bp.planted.values().iterator().next().location().lineNumber();
            } catch (RuntimeException e) {
                // The class went: the requested line stands.
            }
            out.put("line", line);
            Set<String> loaders = new HashSet<>();
            for (ReferenceType rt : bp.planted.keySet()) {
                try {
                    ClassLoaderReference loader = rt.classLoader();
                    loaders.add(loader == null ? "boot" : String.valueOf(loader.uniqueID()));
                } catch (RuntimeException e) {
                    // Unloaded meanwhile.
                }
            }
            List<String> notes = new ArrayList<>();
            if (loaders.size() > 1) {
                notes.add("Set in " + bp.planted.size() + " classes from " + loaders.size()
                    + " class loaders that carry the same source file: JDI does not record which directory a class was compiled from");
            }
            if (src.declaredKey != null) {
                String primary = primaryClassOf(src.declaredKey);
                List<String> byName = new ArrayList<>();
                for (ReferenceType rt : bp.planted.keySet()) {
                    if (sourceKeyOf(rt) == null && !rt.name().equals(primary)) byName.add(rt.name());
                }
                if (!byName.isEmpty()) {
                    notes.add("Set in " + String.join(", ", byName) + " by name only: it has no SourceFile attribute"
                        + " (compiled with -g:lines or -g:none), so whether it is declared in this file could not be checked");
                }
            }
            if (!notes.isEmpty()) out.put("message", String.join("; ", notes));
            return out;
        }
        out.put("verified", false);
        out.put("line", bp.line);
        out.put("message", whyNotSet(src, bp));
        return out;
    }

    private String whyNotSet(LineSource src, LineBp bp) {
        String contested = src.contestedBy;
        if (contested == null && src.declaredKey != null) contested = otherFileNaming(src, src.declaredKey);
        if (contested != null) {
            return "Ambiguous source: " + src.request + " and " + contested + " both name "
                + (src.declaredKey != null ? src.declaredKey : "the same package-relative file")
                + ", and JDI does not record which file a loaded class was compiled from, so neither is set";
        }
        if (src.types.isEmpty()) {
            String pending = "Class not yet loaded, breakpoint pending";
            if (src.className != null && !src.simpleNameMatches.isEmpty()) {
                pending += ": no loaded class is named " + src.className + ", and a class name here is the fully qualified one ("
                    + String.join(", ", src.simpleNameMatches) + " is loaded)";
            } else if (src.className == null && src.declaredKey == null) {
                pending += ": " + src.request + " " + src.unread
                    + ", so its package is unknown and only a class whose package path the path ends with will bind";
            }
            return pending;
        }
        List<String> withLines = new ArrayList<>();
        List<String> withoutLines = new ArrayList<>();
        for (ReferenceType rt : src.types) {
            boolean lines;
            try {
                lines = !rt.allLineLocations().isEmpty();
            } catch (AbsentInformationException | ObjectCollectedException e) {
                lines = false;
            }
            (lines ? withLines : withoutLines).add(rt.name());
        }
        if (withLines.isEmpty()) {
            return String.join(", ", withoutLines) + (withoutLines.size() == 1 ? " has" : " have")
                + " no line numbers (compiled with -g:none or -g:source): recompile with -g or -g:lines; breakpoint pending";
        }
        return "No executable code at line " + bp.line + " in " + String.join(", ", withLines)
            + " (the classes of this file loaded so far); breakpoint pending until another class of the file loads";
    }

    /** Queue a "changed" event for every breakpoint whose answer moved since it was last reported. Caller holds lineBpLock. */
    private void collectChanged(List<Map<String, Object>> events) {
        for (LineSource src : lineSources.values()) {
            for (LineBp bp : src.bps) {
                Map<String, Object> now = describe(src, bp);
                String signature = now.get("verified") + "|" + now.get("line") + "|" + now.get("message");
                if (signature.equals(bp.reported)) continue;
                bp.reported = signature;
                Map<String, Object> event = mapOf("reason", "changed");
                event.put("breakpoint", now);
                events.add(event);
            }
        }
    }

    private void sendBreakpointEvents(List<Map<String, Object>> events) {
        for (Map<String, Object> event : events) sendEvent("breakpoint", event);
    }

    /** A file a breakpoint named for a package-relative path, for the stop side. */
    private void rememberSourceFile(String key, LineSource src) {
        knownSourceFiles.computeIfAbsent(key, k -> new ConcurrentHashMap<>()).put(src.identity, src.request);
        src.remembered.add(key);
    }

    /**
     * A source's breakpoints are gone. The stop side keeps the file it named
     * (a stop in that class still answers it), unless another file has named
     * the same path too: then the remaining one is the file again.
     */
    private void forgetSourceFile(LineSource src) {
        for (String key : src.remembered) {
            Map<String, String> files = knownSourceFiles.get(key);
            if (files != null && files.size() > 1) files.remove(src.identity);
        }
    }

    /**
     * The file a breakpoint named for this class, when exactly one file has
     * named its package-relative path (or, for a class with no SourceFile,
     * when a source holds it by name). Null otherwise.
     */
    private String knownPathFor(ReferenceType type) {
        String key = sourceKeyOf(type);
        if (key != null) {
            Map<String, String> files = knownSourceFiles.get(key);
            if (files != null && files.size() == 1) return files.values().iterator().next();
            return null;
        }
        synchronized (lineBpLock) {
            for (LineSource src : lineSources.values()) {
                if (src.className == null && src.types.contains(type)) return src.request;
            }
        }
        return null;
    }

    /** Set the breakpoints set before the VM connected on the classes it has loaded, and watch for the rest. */
    private void registerPendingBreakpoints() {
        List<Map<String, Object>> events = new ArrayList<>();
        synchronized (lineBpLock) {
            if (vm == null || lineSources.isEmpty()) return;
            rebindAll();
            collectChanged(events);
        }
        sendBreakpointEvents(events);
    }

    /**
     * Checks if the given string looks like a Java class name (simple or
     * fully-qualified) rather than a file path. A class name has no path
     * separators and does not end with ".java".
     */
    private static boolean isJavaFqcn(String s) {
        return s != null && !s.contains("/") && !s.contains("\\") && !s.endsWith(".java");
    }

    private void handleSetBreakpoints(int reqSeq, Map<String, Object> args) {
        Map<String, Object> source = map(args, "source");
        String sourcePath = source != null ? str(source, "path") : null;
        List<Object> breakpointSpecs = list(args, "breakpoints");

        List<Map<String, Object>> results = new ArrayList<>();

        if (sourcePath == null || breakpointSpecs == null) {
            sendResponse(reqSeq, "setBreakpoints", true, mapOf("breakpoints", results));
            return;
        }

        List<Map<String, Object>> events = new ArrayList<>();
        synchronized (lineBpLock) {
            // Replace-all for this source: its old requests go, and with no
            // breakpoints left so does the source (and any watch only it needed).
            LineSource old = lineSources.remove(sourcePath);
            if (old != null) {
                if (vm != null) unplantAll(old);
                forgetSourceFile(old);
            }
            LineSource src = null;
            if (!breakpointSpecs.isEmpty()) {
                src = newLineSource(sourcePath);
                for (Object bpObj : breakpointSpecs) {
                    Map<String, Object> bpSpec = asMap(bpObj);
                    src.bps.add(new LineBp(nextBreakpointId.getAndIncrement(), intVal(bpSpec, "line"),
                        str(bpSpec, "condition"), str(bpSpec, "suspendPolicy")));
                }
                lineSources.put(sourcePath, src);
                if (src.declaredKey != null) rememberSourceFile(src.declaredKey, src);
            }
            if (vm != null) {
                // Every source, not only this one: a file that now names the
                // same path as another, or no longer does, changes both.
                rebindAll();
            } else {
                reconcileWatches();
            }
            if (src != null) {
                for (LineBp bp : src.bps) {
                    Map<String, Object> answer = describe(src, bp);
                    bp.reported = answer.get("verified") + "|" + answer.get("line") + "|" + answer.get("message");
                    results.add(answer);
                }
            }
            collectChanged(events);
        }
        sendResponse(reqSeq, "setBreakpoints", true, mapOf("breakpoints", results));
        sendBreakpointEvents(events);
    }

    /**
     * The line-breakpoint requests and class-prepare watches this bridge
     * holds in the VM, read from the VM's own request lists (a test probe,
     * answered only under --debug).
     */
    private void handleBreakpointState(int reqSeq) {
        List<Map<String, Object>> requests = new ArrayList<>();
        List<Map<String, Object>> watches = new ArrayList<>();
        if (vm != null) {
            EventRequestManager erm = vm.eventRequestManager();
            for (BreakpointRequest br : erm.breakpointRequests()) {
                Object source = br.getProperty("jdi-bp-source");
                if (source == null) continue;
                Map<String, Object> entry = new HashMap<>();
                entry.put("source", source);
                entry.put("id", br.getProperty("jdi-bp-id"));
                entry.put("enabled", br.isEnabled());
                try {
                    Location loc = br.location();
                    ReferenceType type = loc.declaringType();
                    entry.put("type", type.name());
                    entry.put("line", loc.lineNumber());
                    ClassLoaderReference loader = type.classLoader();
                    entry.put("loader", loader == null ? "boot" : String.valueOf(loader.uniqueID()));
                } catch (RuntimeException e) {
                    entry.put("type", "<unreadable: " + e.getClass().getSimpleName() + ">");
                }
                requests.add(entry);
            }
            for (ClassPrepareRequest cpr : erm.classPrepareRequests()) {
                Object watch = cpr.getProperty("jdi-bp-watch");
                Object source = cpr.getProperty("jdi-bp-source");
                if (watch == null && source == null) continue;
                Map<String, Object> entry = new HashMap<>();
                entry.put("watch", watch != null ? watch : "source:" + source);
                entry.put("enabled", cpr.isEnabled());
                watches.add(entry);
            }
        }
        Map<String, Object> body = new HashMap<>();
        body.put("lineRequests", requests);
        body.put("lineWatches", watches);
        sendResponse(reqSeq, "jdiBreakpointState", true, body);
    }

    // ========== Function Breakpoints (issue #292) ==========

    /**
     * DAP setFunctionBreakpoints: break on entry to a named method. Names are
     * bare ("helper"), class-qualified ("Foo.helper", "com.example.Foo.helper",
     * "Outer.Inner.helper"), or constructors ("Foo.&lt;init&gt;"). Replace-all
     * semantics like setBreakpoints, but session-global: every call replaces
     * the entire set. Binding plants a plain BreakpointRequest at each concrete
     * overload's entry location (the jdb "stop in" technique — full speed, no
     * MethodEntryRequest); classes not yet loaded bind later via
     * ClassPrepareRequests and report through breakpoint "changed" events.
     */
    private void handleSetFunctionBreakpoints(int reqSeq, Map<String, Object> args) {
        List<Object> specs = list(args, "breakpoints");
        List<Map<String, Object>> results = new ArrayList<>();
        synchronized (fnBpLock) {
            clearFunctionBreakpointRequests();
            if (specs != null) {
                for (Object specObj : specs) {
                    Map<String, Object> spec = asMap(specObj);
                    Map<String, Object> record = new HashMap<>();
                    record.put("id", nextBreakpointId.getAndIncrement());
                    record.put("verified", false);
                    String name = str(spec, "name");
                    if (name == null || name.trim().isEmpty()) {
                        record.put("invalid", true);
                        record.put("message", "Function breakpoint requires a name");
                    } else {
                        name = name.trim();
                        // Rightmost-dot split is unambiguous: method names cannot
                        // contain dots, so the last segment is always the method
                        // (including <init>/<clinit>).
                        int lastDot = name.lastIndexOf('.');
                        record.put("name", name);
                        if (lastDot > 0) {
                            record.put("classPart", name.substring(0, lastDot));
                        }
                        record.put("methodName", lastDot > 0 ? name.substring(lastDot + 1) : name);
                        String condition = str(spec, "condition");
                        if (condition != null && !condition.isEmpty()) {
                            record.put("condition", condition);
                        }
                    }
                    functionBreakpoints.add(record);
                }
            }

            if (!functionBreakpoints.isEmpty() && vm != null) {
                bindFunctionBreakpointsOnLoadedClasses();
                registerFunctionBreakpointWatches();
            }

            for (Map<String, Object> record : functionBreakpoints) {
                results.add(functionBreakpointResult(record));
            }
        }
        sendResponse(reqSeq, "setFunctionBreakpoints", true, mapOf("breakpoints", results));
    }

    /** Replace-all cleanup: delete every request tagged jdi-fnbp-name and the
     *  record list. The tag key is disjoint from the line-breakpoint
     *  jdi-bp-source tag, so neither cleanup can touch the other's requests. */
    private void clearFunctionBreakpointRequests() {
        functionBreakpoints.clear();
        if (vm == null) return;
        EventRequestManager erm = vm.eventRequestManager();
        List<EventRequest> toRemove = new ArrayList<>();
        for (BreakpointRequest br : erm.breakpointRequests()) {
            if (br.getProperty("jdi-fnbp-name") != null) toRemove.add(br);
        }
        for (ClassPrepareRequest cpr : erm.classPrepareRequests()) {
            if (cpr.getProperty("jdi-fnbp-name") != null) toRemove.add(cpr);
        }
        for (EventRequest req : toRemove) {
            erm.deleteEventRequest(req);
        }
    }

    /** One pass over loaded classes, binding every matching record. */
    private void bindFunctionBreakpointsOnLoadedClasses() {
        for (ReferenceType rt : vm.allClasses()) {
            for (Map<String, Object> record : functionBreakpoints) {
                if (record.containsKey("invalid")) continue;
                if (fnBpClassMatches(str(record, "classPart"), rt)) {
                    bindFunctionBreakpointOnType(record, rt);
                }
            }
        }
    }

    /**
     * Does the prepared/loaded type match a record's class qualifier?
     * classPart == null (bare method name) matches any non-JDK type — bare
     * names never target JDK internals (qualified names still can).
     */
    private boolean fnBpClassMatches(String classPart, ReferenceType rt) {
        String rtName = rt.name();
        if (classPart == null) {
            return !rtName.startsWith("java.") && !rtName.startsWith("javax.")
                && !rtName.startsWith("sun.") && !rtName.startsWith("jdk.")
                && !rtName.startsWith("com.sun.");
        }
        if (rtName.equals(classPart) || rtName.endsWith("." + classPart)) return true;
        // Inner classes: JDI reports Outer$Inner, the DAP name says Outer.Inner
        String normalized = rtName.replace('$', '.');
        return normalized.equals(classPart) || normalized.endsWith("." + classPart);
    }

    /**
     * Bind one record on one type: a BreakpointRequest at the entry location of
     * every concrete overload (abstract/native methods have no bytecode).
     * Idempotent per (name, Location), so the initial scan, racing class
     * prepares, and repeated prepares from multiple classloaders never
     * duplicate requests. First successful bind records the reported location.
     */
    private void bindFunctionBreakpointOnType(Map<String, Object> record, ReferenceType rt) {
        String name = str(record, "name");
        String methodName = str(record, "methodName");
        EventRequestManager erm = vm.eventRequestManager();
        try {
            for (Method m : rt.methodsByName(methodName)) {
                if (m.isAbstract() || m.isNative()) continue;
                Location loc = m.location();
                if (loc == null) continue;
                if (hasFunctionBreakpointAt(erm, name, loc)) continue;
                BreakpointRequest bpr = erm.createBreakpointRequest(loc);
                bpr.putProperty("jdi-fnbp-name", name);
                bpr.putProperty("jdi-fnbp-id", record.get("id"));
                String condition = str(record, "condition");
                if (condition != null && !condition.isEmpty()) {
                    bpr.putProperty("condition", condition);
                }
                bpr.setSuspendPolicy(EventRequest.SUSPEND_ALL);
                bpr.enable();
                if (!Boolean.TRUE.equals(record.get("verified"))) {
                    record.put("verified", true);
                    if (loc.lineNumber() > 0) {
                        record.put("boundLine", loc.lineNumber());
                    }
                    try {
                        record.put("boundSource", loc.sourcePath());
                    } catch (AbsentInformationException e) {
                        // no source info — omit
                    }
                }
                log("Function breakpoint '" + name + "' bound at " + rt.name() + "." + m.name() + m.signature());
            }
        } catch (ClassNotPreparedException e) {
            // allClasses() can surface unprepared types — they bind on prepare
        } catch (ObjectCollectedException e) {
            // type unloaded mid-scan — nothing to bind
        }
    }

    private boolean hasFunctionBreakpointAt(EventRequestManager erm, String name, Location loc) {
        for (BreakpointRequest br : erm.breakpointRequests()) {
            if (name != null && name.equals(br.getProperty("jdi-fnbp-name")) && loc.equals(br.location())) {
                return true;
            }
        }
        return false;
    }

    /**
     * Watch future class loads so unbound (and multi-classloader) records keep
     * binding for the whole session, mirroring the line-breakpoint CPRs.
     * Qualified names get a narrow filter; bare names share one unfiltered
     * watch with JDK exclusions (the cost of an unfiltered watch is one
     * suspend/resume per non-JDK class prepare — same class of overhead as the
     * per-source line-breakpoint CPRs).
     */
    private void registerFunctionBreakpointWatches() {
        EventRequestManager erm = vm.eventRequestManager();
        boolean needBareWatch = false;
        for (Map<String, Object> record : functionBreakpoints) {
            if (record.containsKey("invalid")) continue;
            String classPart = str(record, "classPart");
            if (classPart == null) {
                needBareWatch = true;
                continue;
            }
            // JDI class filters only allow a leading/trailing '*': over-match on
            // the last segment and refilter precisely in fnBpClassMatches when
            // the prepare event arrives (same trick as the line-breakpoint CPRs).
            String lastSegment = classPart.contains(".")
                ? classPart.substring(classPart.lastIndexOf('.') + 1) : classPart;
            ClassPrepareRequest cpr = erm.createClassPrepareRequest();
            cpr.addClassFilter("*" + lastSegment);
            cpr.putProperty("jdi-fnbp-name", str(record, "name"));
            cpr.setSuspendPolicy(EventRequest.SUSPEND_ALL);
            cpr.enable();
        }
        if (needBareWatch) {
            ClassPrepareRequest cpr = erm.createClassPrepareRequest();
            cpr.addClassExclusionFilter("java.*");
            cpr.addClassExclusionFilter("javax.*");
            cpr.addClassExclusionFilter("sun.*");
            cpr.addClassExclusionFilter("jdk.*");
            cpr.addClassExclusionFilter("com.sun.*");
            cpr.putProperty("jdi-fnbp-name", "*");
            cpr.setSuspendPolicy(EventRequest.SUSPEND_ALL);
            cpr.enable();
            log("Registered shared bare-name function-breakpoint watch");
        }
    }

    /**
     * Bind function breakpoints that were set before the VM connected
     * (defensive: in the normal worker flow the VM exists first). Called from
     * handleAttach/handleLaunch beside registerPendingBreakpoints.
     */
    private void registerPendingFunctionBreakpoints() {
        synchronized (fnBpLock) {
            if (functionBreakpoints.isEmpty() || vm == null) return;
            List<Map<String, Object>> unverifiedBefore = new ArrayList<>();
            for (Map<String, Object> record : functionBreakpoints) {
                if (!Boolean.TRUE.equals(record.get("verified"))) unverifiedBefore.add(record);
            }
            bindFunctionBreakpointsOnLoadedClasses();
            registerFunctionBreakpointWatches();
            for (Map<String, Object> record : unverifiedBefore) {
                if (Boolean.TRUE.equals(record.get("verified"))) {
                    emitFunctionBreakpointChangedEvent(record);
                }
            }
        }
    }

    /**
     * Deferred function-breakpoint binding. Called for EVERY ClassPrepareEvent
     * regardless of which request fired — one prepare can satisfy line and
     * function breakpoints at once, and dispatching by request tag would drop
     * one of them.
     */
    private int handleClassPreparedForFunctionBreakpoints(ReferenceType refType) {
        int replanted = 0;
        synchronized (fnBpLock) {
            if (functionBreakpoints.isEmpty()) return 0;
            for (Map<String, Object> record : functionBreakpoints) {
                if (record.containsKey("invalid")) continue;
                if (!fnBpClassMatches(str(record, "classPart"), refType)) continue;
                boolean wasVerified = Boolean.TRUE.equals(record.get("verified"));
                bindFunctionBreakpointOnType(record, refType);
                if (Boolean.TRUE.equals(record.get("verified"))) {
                    replanted++;
                }
                if (!wasVerified && Boolean.TRUE.equals(record.get("verified"))) {
                    emitFunctionBreakpointChangedEvent(record);
                }
            }
        }
        return replanted;
    }

    /** First-bind notification, reusing the id from the setFunctionBreakpoints
     *  response — the client matches function breakpoints by that id alone.
     *  Later overload/classloader binds are silent (no boundLine flapping). */
    private void emitFunctionBreakpointChangedEvent(Map<String, Object> record) {
        Map<String, Object> bpEvent = new HashMap<>();
        bpEvent.put("reason", "changed");
        Map<String, Object> bpBody = new HashMap<>();
        bpBody.put("id", record.get("id"));
        bpBody.put("verified", true);
        if (record.get("boundLine") != null) {
            bpBody.put("line", record.get("boundLine"));
        }
        if (record.get("boundSource") != null) {
            bpBody.put("source", mapOf("path", str(record, "boundSource")));
        }
        bpEvent.put("breakpoint", bpBody);
        sendEvent("breakpoint", bpEvent);
        log("Function breakpoint '" + str(record, "name") + "' verified (deferred bind)");
    }

    /** Positional response entry for one record. */
    private Map<String, Object> functionBreakpointResult(Map<String, Object> record) {
        Map<String, Object> bp = new HashMap<>();
        bp.put("id", record.get("id"));
        if (Boolean.TRUE.equals(record.get("verified"))) {
            bp.put("verified", true);
            if (record.get("boundLine") != null) {
                bp.put("line", record.get("boundLine"));
            }
            if (record.get("boundSource") != null) {
                bp.put("source", mapOf("path", str(record, "boundSource")));
            }
        } else {
            bp.put("verified", false);
            String message = str(record, "message");
            if (message == null) {
                message = vm == null
                    ? "VM not started, function breakpoint pending"
                    : "Function '" + str(record, "name") + "' not bound yet (class not loaded, breakpoint pending)";
            }
            bp.put("message", message);
        }
        return bp;
    }

    private void handleConfigurationDone(int reqSeq, Map<String, Object> args) {
        sendResponse(reqSeq, "configurationDone", true, new HashMap<>());

        if (launchSuspended) {
            launchSuspended = false;

            if (stopOnEntry) {
                // stopOnEntry=true: send stopped event, keep VM suspended
                long threadId = 1;
                ThreadReference reportable = pickReportableThread();
                if (reportable != null) threadId = reportable.uniqueID();

                sendStoppedEvent("entry", threadId);
            } else {
                // stopOnEntry=false: resume the VM so breakpoints can fire
                try {
                    resumeAllThreads();
                } catch (Exception e) {
                    log("Error resuming VM after configurationDone: " + e.getMessage());
                }
            }
        }
    }

    private void handleThreads(int reqSeq, Map<String, Object> args) {
        List<Map<String, Object>> threads = new ArrayList<>();
        if (vm != null) {
            try {
                // Issue #352: list the reportable thread (usually "main") first.
                // Clients commonly take threads[0] as the pause / stack-trace
                // target, and raw allThreads() order starts with JVM system
                // threads like "Reference Handler" that report no user frames.
                ThreadReference first = pickReportableThread();
                if (first != null) {
                    Map<String, Object> t = new HashMap<>();
                    t.put("id", first.uniqueID());
                    t.put("name", first.name());
                    threads.add(t);
                }
                for (ThreadReference tr : vm.allThreads()) {
                    if (first != null && tr.uniqueID() == first.uniqueID()) continue;
                    Map<String, Object> t = new HashMap<>();
                    t.put("id", tr.uniqueID());
                    t.put("name", tr.name());
                    threads.add(t);
                }
            } catch (VMDisconnectedException e) {
                // VM already gone
            }
        }
        sendResponse(reqSeq, "threads", true, mapOf("threads", threads));
    }

    private void handleStackTrace(int reqSeq, Map<String, Object> args) {
        long threadId = longVal(args, "threadId");
        List<Map<String, Object>> frames = new ArrayList<>();
        String message = null;

        if (vm != null) {
            try {
                ThreadReference thread = findThread(threadId);
                try {
                    if (thread != null) {
                        collectFrames(thread, frames);
                    }
                } catch (IncompatibleThreadStateException e) {
                    // Issue #352: the requested thread cannot report frames
                    // (not suspended, or a system thread with no user frames).
                    // Retry once against a thread that can.
                    log("Thread not suspended for stack trace: " + e.getMessage());
                    ThreadReference retry = pickReportableThread();
                    if (retry != null && (thread == null || retry.uniqueID() != thread.uniqueID())) {
                        try {
                            collectFrames(retry, frames);
                        } catch (IncompatibleThreadStateException e2) {
                            // still nothing usable — fall through to the message
                        }
                    }
                    if (frames.isEmpty()) {
                        message = "Thread " + threadId + " is not suspended; no frames available";
                    }
                }
            } catch (VMDisconnectedException e) {
                // VM already gone
            }
        }

        Map<String, Object> body = new HashMap<>();
        body.put("stackFrames", frames);
        body.put("totalFrames", frames.size());
        if (message != null) body.put("message", message);
        sendResponse(reqSeq, "stackTrace", true, body);
    }

    /** Collect DAP stack frames for one thread into {@code frames}.
     *  Throws IncompatibleThreadStateException when the thread cannot report
     *  frames so handleStackTrace can retry against a reportable thread. */
    private void collectFrames(ThreadReference thread, List<Map<String, Object>> frames)
            throws IncompatibleThreadStateException {
        synchronized (refLock) {
            collectFramesLocked(thread, frames);
        }
    }

    private void collectFramesLocked(ThreadReference thread, List<Map<String, Object>> frames)
            throws IncompatibleThreadStateException {
        long generation = generationOf(thread.uniqueID());
        List<StackFrame> jdiFrames = thread.frames();

        for (int i = 0; i < jdiFrames.size(); i++) {
            StackFrame sf = jdiFrames.get(i);
            Location loc = sf.location();
            int frameId = encodeFrameId(new FrameRef(thread, i, loc, generation));

            Map<String, Object> frame = new HashMap<>();
            frame.put("id", frameId);
            // Fully qualified names (java.lang.Thread.sleep0, not sleep0)
            // match JDWP/IDE conventions and let clients recognize
            // JDK-internal frames by name.
            frame.put("name", loc.declaringType().name() + "." + loc.method().name());
            frame.put("line", loc.lineNumber());
            frame.put("column", 0);

            // Source info
            Map<String, Object> source = new HashMap<>();
            try {
                source.put("name", loc.sourceName());
                source.put("path", resolveSourcePath(loc));
            } catch (AbsentInformationException e) {
                source.put("name", loc.declaringType().name());
            }
            frame.put("source", source);

            frames.add(frame);
        }
    }

    private void handleScopes(int reqSeq, Map<String, Object> args) {
        int frameId = intVal(args, "frameId");
        List<Map<String, Object>> scopes = new ArrayList<>();
        if (vm == null) {
            sendErrorResponse(reqSeq, "scopes", "No active debug session");
            return;
        }

        FrameRef frame;
        try {
            frame = liveFrameRef(frameId);
        } catch (StaleReferenceException e) {
            sendErrorResponse(reqSeq, "scopes", e.getMessage());
            return;
        }

        // A scope reference names its frame; its variables are read from the
        // thread when they are asked for.
        int scopeRef = nextVarRef.getAndIncrement();
        scopeRefMap.put(scopeRef, frame);

        Map<String, Object> locals = new HashMap<>();
        locals.put("name", "Locals");
        locals.put("variablesReference", scopeRef);
        locals.put("expensive", false);
        scopes.add(locals);

        sendResponse(reqSeq, "scopes", true, mapOf("scopes", scopes));
    }

    private void handleVariables(int reqSeq, Map<String, Object> args) {
        int varRef = intVal(args, "variablesReference");
        List<Map<String, Object>> variables = new ArrayList<>();
        if (vm == null) {
            sendErrorResponse(reqSeq, "variables", "No active debug session");
            return;
        }

        {
            try {
                FrameRef scope = scopeRefMap.get(varRef);
                if (scope != null) {
                    // Locals of a frame, read from the thread now (issue #1547)
                    variables = getFrameVariables(readFrame(scope, "variablesReference " + varRef), scope);
                } else {
                    ObjectRef obj = varRefMap.get(varRef);
                    if (obj == null) {
                        throw new StaleReferenceException(varRef > 0 && varRef < nextVarRef.get()
                            ? staleMessage("variablesReference " + varRef)
                            : "Unknown variablesReference " + varRef);
                    }
                    if (generationOf(obj.threadId) != obj.generation) {
                        throw new StaleReferenceException(staleMessage("variablesReference " + varRef));
                    }
                    if (obj.object instanceof ArrayReference) {
                        variables = getArrayElements((ArrayReference) obj.object, obj);
                    } else {
                        variables = getObjectFields(obj.object, obj);
                    }
                }
            } catch (StaleReferenceException e) {
                sendErrorResponse(reqSeq, "variables", e.getMessage());
                return;
            } catch (ObjectCollectedException e) {
                sendErrorResponse(reqSeq, "variables", "variablesReference " + varRef
                    + " names an object the program no longer holds: it was garbage-collected.");
                return;
            } catch (Exception e) {
                // An unreadable frame is an error, never an empty scope (issue #1295)
                log("Error getting variables: " + e.getMessage());
                sendErrorResponse(reqSeq, "variables", "Cannot read variablesReference " + varRef + ": "
                    + e.getClass().getSimpleName() + (e.getMessage() != null ? ": " + e.getMessage() : ""));
                return;
            }
        }

        sendResponse(reqSeq, "variables", true, mapOf("variables", variables));
    }

    private List<Map<String, Object>> getFrameVariables(StackFrame sf, FrameRef owner) {
        List<Map<String, Object>> vars = new ArrayList<>();
        try {
            List<LocalVariable> locals = sf.visibleVariables();
            Map<LocalVariable, Value> values = sf.getValues(locals);
            for (LocalVariable lv : locals) {
                Value val = values.get(lv);
                vars.add(makeVariable(lv.name(), lv.typeName(), val, owner.thread, owner.generation));
            }

            // Add 'this' if available (null in a static method)
            ObjectReference thisObj = sf.thisObject();
            if (thisObj != null) {
                vars.add(makeVariable("this", thisObj.referenceType().name(), thisObj, owner.thread, owner.generation));
            }
        } catch (AbsentInformationException e) {
            Map<String, Object> v = new HashMap<>();
            v.put("name", "<no debug info>");
            v.put("value", "Compile with javac -g to see variables");
            v.put("variablesReference", 0);
            vars.add(v);
        }
        // InvalidStackFrameException is not caught here: the frame was just
        // read from its thread, so it means the thread ran, and the caller
        // answers an error instead of an empty scope (issue #1295).
        return vars;
    }

    // Neither getArrayElements nor getObjectFields catches: an object that was
    // collected, or a VM that went away, fails the read (issue #1295).
    private List<Map<String, Object>> getArrayElements(ArrayReference arr, ObjectRef owner) {
        List<Map<String, Object>> vars = new ArrayList<>();
        int length = arr.length();
        for (int i = 0; i < length; i++) {
            Value val = arr.getValue(i);
            String valStr = val == null ? "null" : val.toString();
            String typeName = val == null ? "null" : val.type().name();
            Map<String, Object> v = new HashMap<>();
            v.put("name", "[" + i + "]");
            v.put("value", valStr);
            v.put("type", typeName);
            if (val instanceof ObjectReference && !(val instanceof StringReference)) {
                int ref = nextVarRef.getAndIncrement();
                varRefMap.put(ref, new ObjectRef((ObjectReference) val, owner.thread, owner.generation));
                v.put("variablesReference", ref);
            } else {
                v.put("variablesReference", 0);
            }
            vars.add(v);
        }
        return vars;
    }

    private List<Map<String, Object>> getObjectFields(ObjectReference objRef, ObjectRef owner) {
        List<Map<String, Object>> vars = new ArrayList<>();
        ReferenceType type = objRef.referenceType();
        for (Field field : type.allFields()) {
            if (field.isStatic()) continue; // skip static fields by default
            Value val = objRef.getValue(field);
            vars.add(makeVariable(field.name(), field.typeName(), val, owner.thread, owner.generation));
        }
        return vars;
    }

    /** A DAP variable; an expandable value gets a reference owned by the given thread's stop. */
    private Map<String, Object> makeVariable(String name, String typeName, Value val, ThreadReference thread, long generation) {
        Map<String, Object> v = new HashMap<>();
        v.put("name", name);
        v.put("type", typeName);

        if (val == null) {
            v.put("value", "null");
            v.put("variablesReference", 0);
        } else if (val instanceof PrimitiveValue) {
            v.put("value", val.toString());
            v.put("variablesReference", 0);
        } else if (val instanceof StringReference) {
            v.put("value", "\"" + ((StringReference) val).value() + "\"");
            v.put("variablesReference", 0);
        } else if (val instanceof ArrayReference) {
            ArrayReference arr = (ArrayReference) val;
            int ref = nextVarRef.getAndIncrement();
            varRefMap.put(ref, new ObjectRef(arr, thread, generation));
            v.put("value", typeName + "[" + arr.length() + "]");
            v.put("variablesReference", ref);
            v.put("indexedVariables", arr.length());
        } else if (val instanceof ObjectReference) {
            ObjectReference obj = (ObjectReference) val;
            int ref = nextVarRef.getAndIncrement();
            varRefMap.put(ref, new ObjectRef(obj, thread, generation));
            // Try toString for a preview
            String preview = obj.referenceType().name() + "@" + obj.uniqueID();
            v.put("value", preview);
            v.put("variablesReference", ref);
        } else {
            v.put("value", val.toString());
            v.put("variablesReference", 0);
        }

        return v;
    }

    private void handleContinue(int reqSeq, Map<String, Object> args) {
        lastException = null;
        if (vm == null) {
            sendErrorResponse(reqSeq, "continue", "No active debug session");
            return;
        }
        long threadId = longVal(args, "threadId");
        boolean allContinued;
        try {
            if (!lastStopAllThreads && threadId > 0) {
                // Only a single thread was suspended — resume just that thread
                for (ThreadReference t : vm.allThreads()) {
                    if (t.uniqueID() == threadId) {
                        resumeOneThread(t);
                        break;
                    }
                }
                allContinued = false;
            } else {
                resumeAllThreads();
                allContinued = true;
            }
        } catch (VMDisconnectedException e) {
            allContinued = true;
        }
        Map<String, Object> body = new HashMap<>();
        body.put("allThreadsContinued", allContinued);
        sendResponse(reqSeq, "continue", true, body);
    }

    private void handlePause(int reqSeq, Map<String, Object> args) {
        if (vm == null) {
            sendErrorResponse(reqSeq, "pause", "No active debug session");
            return;
        }
        long threadId = longVal(args, "threadId");
        try {
            if (threadId > 0) {
                // Pause a specific thread
                for (ThreadReference t : vm.allThreads()) {
                    if (t.uniqueID() == threadId) {
                        // Idempotent: pausing an already-suspended thread must not
                        // deepen its JDI suspend count, or a single resume won't
                        // release it.
                        if (!t.isSuspended()) {
                            t.suspend();
                        }
                        sendStoppedEvent("pause", t.uniqueID(), false);
                        sendResponse(reqSeq, "pause", true, new HashMap<>());
                        return;
                    }
                }
                sendErrorResponse(reqSeq, "pause", "Thread not found: " + threadId);
            } else {
                // Pause all threads (threadId 0 or absent). Idempotent: a JVM
                // launched with JDWP suspend=y already holds every thread at
                // suspend count 1; vm.suspend() here would raise it to 2 while
                // continue's single vm.resume() only takes it back to 1, leaving
                // the VM permanently frozen. Skip the suspend when nothing is
                // running, but still emit the stopped event so the client's
                // state machine settles.
                boolean anyRunning = false;
                for (ThreadReference t : vm.allThreads()) {
                    if (!t.isSuspended()) {
                        anyRunning = true;
                        break;
                    }
                }
                if (anyRunning) {
                    vm.suspend();
                } else {
                    log("Pause: VM already fully suspended; reporting stopped without deepening suspend count");
                }
                // Issue #352: announce a thread that can actually report frames.
                // allThreads().get(0) is typically a JVM system thread (e.g.
                // "Reference Handler") whose stackTrace comes back empty.
                ThreadReference reportable = pickReportableThread();
                long stoppedThreadId = reportable != null ? reportable.uniqueID() : 0;
                sendStoppedEvent("pause", stoppedThreadId);
                sendResponse(reqSeq, "pause", true, new HashMap<>());
            }
        } catch (VMDisconnectedException e) {
            sendErrorResponse(reqSeq, "pause", "VM disconnected");
        }
    }

    private void handleStep(int reqSeq, Map<String, Object> args, int depth) {
        long threadId = longVal(args, "threadId");
        String cmdName = stepCommandName(depth);
        lastException = null;

        if (vm == null) {
            sendErrorResponse(reqSeq, cmdName, "No active debug session");
            return;
        }

        try {
            ThreadReference thread = findThread(threadId);
            if (thread == null) {
                sendErrorResponse(reqSeq, cmdName, "Thread not found: " + threadId);
                return;
            }
            EventRequestManager erm = vm.eventRequestManager();
            StepRequest stepReq = erm.createStepRequest(thread, StepRequest.STEP_LINE, depth);
            stepReq.addCountFilter(1);
            stepReq.setSuspendPolicy(EventRequest.SUSPEND_ALL);
            stepReq.enable();
            resumeAllThreads();
        } catch (Exception e) {
            sendErrorResponse(reqSeq, cmdName, "Step error: " + e.getMessage());
            return;
        }
        sendResponse(reqSeq, cmdName, true, new HashMap<>());
    }

    private void handleDisconnect(int reqSeq, Map<String, Object> args) {
        sendResponse(reqSeq, "disconnect", true, new HashMap<>());
        cleanup();
        running = false;
    }

    private void handleTerminate(int reqSeq, Map<String, Object> args) {
        cleanup();
        sendResponse(reqSeq, "terminate", true, new HashMap<>());
    }

    private void handleEvaluate(int reqSeq, Map<String, Object> args) {
        String expression = str(args, "expression");
        Integer frameIdObj = intValOrNull(args, "frameId");

        if (vm == null || expression == null) {
            sendErrorResponse(reqSeq, "evaluate", "No active debug session");
            return;
        }

        try {
            if (frameIdObj == null) {
                sendErrorResponse(reqSeq, "evaluate", "frameId required for evaluation");
                return;
            }
            FrameRef frame;
            try {
                frame = liveFrameRef(frameIdObj);
            } catch (StaleReferenceException e) {
                sendErrorResponse(reqSeq, "evaluate", e.getMessage());
                return;
            }
            // Every read takes the frame from the thread again: a method call
            // in the expression resumes the thread for the call, and JDI
            // invalidates the frames it handed out before (issue #1547).
            final String what = "frameId " + frameIdObj;
            ExprEvaluator evaluator = new ExprEvaluator(expression, vm, frame.thread, () -> {
                try {
                    return readFrame(frame, what);
                } catch (StaleReferenceException | IncompatibleThreadStateException e) {
                    throw new IllegalStateException(e.getMessage(), e);
                }
            });
            Value result;
            invoking.add(frame.threadId);
            try {
                result = evaluator.evaluate();
            } finally {
                invoking.remove(frame.threadId);
            }

            String typeName = result != null ? result.type().name() : "null";
            Map<String, Object> varInfo = makeVariable(expression, typeName, result, frame.thread, frame.generation);
            Map<String, Object> body = new HashMap<>();
            body.put("result", str(varInfo, "value"));
            body.put("type", str(varInfo, "type"));
            body.put("variablesReference", varInfo.get("variablesReference"));
            sendResponse(reqSeq, "evaluate", true, body);

        } catch (Exception e) {
            sendErrorResponse(reqSeq, "evaluate", "Evaluation error: " + e.getMessage());
        }
    }

    private void handleSetExceptionBreakpoints(int reqSeq, Map<String, Object> args) {
        // Basic exception breakpoint support
        List<Object> filters = list(args, "filters");
        if (vm != null) {
            EventRequestManager erm = vm.eventRequestManager();
            // Remove existing exception requests
            for (ExceptionRequest er : new ArrayList<>(erm.exceptionRequests())) {
                erm.deleteEventRequest(er);
            }

            if (filters != null) {
                for (Object f : filters) {
                    String filter = String.valueOf(f);
                    boolean caught = "caught".equals(filter);
                    boolean uncaught = "uncaught".equals(filter);
                    if (caught || uncaught) {
                        ExceptionRequest er = erm.createExceptionRequest(null, caught, uncaught);
                        er.setSuspendPolicy(EventRequest.SUSPEND_ALL);
                        er.enable();
                    }
                }
            }
        }
        sendResponse(reqSeq, "setExceptionBreakpoints", true, new HashMap<>());
    }

    private void handleExceptionInfo(int reqSeq, Map<String, Object> args) {
        ExceptionStop ex = lastException;
        if (vm == null || ex == null) {
            sendErrorResponse(reqSeq, "exceptionInfo", "No exception is currently being reported");
            return;
        }
        long threadId = longVal(args, "threadId");
        if (threadId > 0 && threadId != ex.threadId) {
            sendErrorResponse(reqSeq, "exceptionInfo", "No exception for thread " + threadId);
            return;
        }
        try {
            String fqcn = ex.exception.referenceType().name();
            String message = throwableMessage(ex.exception);
            String simpleName = fqcn.substring(fqcn.lastIndexOf('.') + 1);

            Map<String, Object> details = new HashMap<>();
            if (message != null) details.put("message", message);
            details.put("typeName", simpleName);
            details.put("fullTypeName", fqcn);
            String stackTrace = formatExceptionStackTrace(fqcn, message, ex.threadId);
            if (stackTrace != null) details.put("stackTrace", stackTrace);

            Map<String, Object> body = new HashMap<>();
            body.put("exceptionId", fqcn);
            body.put("breakMode", ex.caught ? "always" : "unhandled");
            body.put("description", message != null ? fqcn + ": " + message : fqcn);
            body.put("details", details);
            sendResponse(reqSeq, "exceptionInfo", true, body);
        } catch (ObjectCollectedException e) {
            sendErrorResponse(reqSeq, "exceptionInfo", "Exception object was garbage collected");
        } catch (VMDisconnectedException e) {
            sendErrorResponse(reqSeq, "exceptionInfo", "VM disconnected");
        }
    }

    /**
     * Read Throwable.detailMessage via JDI field access — no thread invocation,
     * so the suspended debuggee is never resumed. The field is private on
     * java.lang.Throwable, so it must be resolved on the Throwable ClassType
     * (walking up from the subclass), not via fieldByName on the exception's own
     * type. Trade-off: getMessage() overrides are not reflected.
     */
    private String throwableMessage(ObjectReference exception) {
        try {
            ReferenceType rt = exception.referenceType();
            ClassType ct = (rt instanceof ClassType) ? (ClassType) rt : null;
            while (ct != null && !"java.lang.Throwable".equals(ct.name())) {
                ct = ct.superclass();
            }
            if (ct == null) return null;
            Field f = ct.fieldByName("detailMessage");
            if (f == null) return null;
            Value v = exception.getValue(f);
            return (v instanceof StringReference) ? ((StringReference) v).value() : null;
        } catch (RuntimeException e) { // ObjectCollectedException, VMDisconnectedException, ...
            return null;
        }
    }

    /** Format the suspended thread's frames in printStackTrace style; null if unavailable. */
    private String formatExceptionStackTrace(String fqcn, String message, long threadId) {
        ThreadReference thread = findThread(threadId);
        if (thread == null) return null;
        try {
            StringBuilder sb = new StringBuilder(message != null ? fqcn + ": " + message : fqcn);
            List<StackFrame> frames = thread.frames();
            int limit = Math.min(frames.size(), 50);
            for (int i = 0; i < limit; i++) {
                Location loc = frames.get(i).location();
                String source;
                try {
                    source = loc.sourceName() + ":" + loc.lineNumber();
                } catch (AbsentInformationException e) {
                    source = "Unknown Source";
                }
                sb.append("\n\tat ").append(loc.declaringType().name()).append('.')
                  .append(loc.method().name()).append('(').append(source).append(')');
            }
            return sb.toString();
        } catch (IncompatibleThreadStateException e) {
            return null; // thread resumed between stop and request — omit stackTrace
        } catch (RuntimeException e) {
            return null;
        }
    }

    // ========== Hot Reload (redefineClasses) ==========

    private void handleRedefineClasses(int reqSeq, Map<String, Object> args) {
        String classesDir = str(args, "classesDir");
        long since = longVal(args, "sinceTimestamp");

        if (vm == null) {
            sendErrorResponse(reqSeq, "redefineClasses", "No VM attached");
            return;
        }
        if (classesDir == null || classesDir.isEmpty()) {
            sendErrorResponse(reqSeq, "redefineClasses", "classesDir is required");
            return;
        }

        java.nio.file.Path dir = java.nio.file.Paths.get(classesDir);
        if (!java.nio.file.Files.isDirectory(dir)) {
            sendErrorResponse(reqSeq, "redefineClasses", "Not a directory: " + classesDir);
            return;
        }

        try {
            // 1. Scan for .class files, filter by mtime
            List<java.nio.file.Path> classFiles = new ArrayList<>();
            long newestTimestamp = 0;
            java.util.Deque<java.nio.file.Path> stack = new ArrayDeque<>();
            stack.push(dir);
            while (!stack.isEmpty()) {
                java.nio.file.Path current = stack.pop();
                try (java.nio.file.DirectoryStream<java.nio.file.Path> stream =
                        java.nio.file.Files.newDirectoryStream(current)) {
                    for (java.nio.file.Path entry : stream) {
                        if (java.nio.file.Files.isDirectory(entry)) {
                            stack.push(entry);
                        } else if (entry.toString().endsWith(".class")) {
                            long mtime = java.nio.file.Files.getLastModifiedTime(entry).toMillis();
                            if (mtime > newestTimestamp) newestTimestamp = mtime;
                            if (since <= 0 || mtime > since) {
                                classFiles.add(entry);
                            }
                        }
                    }
                }
            }

            // 2. Match against loaded classes and redefine
            List<String> redefined = new ArrayList<>();
            List<Map<String, Object>> failed = new ArrayList<>();
            int skippedNotLoaded = 0;
            int replantedBreakpoints = 0;

            for (java.nio.file.Path classFile : classFiles) {
                // Convert path to FQCN: com/example/Foo$Bar.class -> com.example.Foo$Bar
                String relative = dir.relativize(classFile).toString();
                String fqcn = relative.replace(java.io.File.separatorChar, '.')
                        .replace('/', '.');
                if (fqcn.endsWith(".class")) {
                    fqcn = fqcn.substring(0, fqcn.length() - 6);
                }

                List<ReferenceType> types = vm.classesByName(fqcn);
                if (types.isEmpty()) {
                    skippedNotLoaded++;
                    continue;
                }

                try {
                    byte[] bytes = java.nio.file.Files.readAllBytes(classFile);
                    Map<ReferenceType, byte[]> redefMap = new HashMap<>();
                    redefMap.put(types.get(0), bytes);
                    vm.redefineClasses(redefMap);
                    redefined.add(fqcn);
                    // Issue #370: redefineClasses cancels every BreakpointRequest
                    // in the redefined class (JDI spec) — re-plant them.
                    replantedBreakpoints += replantBreakpointsAfterRedefine(types.get(0));
                } catch (Exception e) {
                    Map<String, Object> entry = new HashMap<>();
                    entry.put("fqcn", fqcn);
                    entry.put("error", e.getClass().getSimpleName() + ": " + e.getMessage());
                    failed.add(entry);
                }
            }

            // 3. Build response
            Map<String, Object> body = new HashMap<>();
            body.put("redefined", redefined);
            body.put("redefinedCount", redefined.size());
            body.put("skippedNotLoaded", skippedNotLoaded);
            body.put("failedCount", failed.size());
            if (!failed.isEmpty()) body.put("failed", failed);
            body.put("scannedFiles", classFiles.size());
            body.put("newestTimestamp", newestTimestamp);
            body.put("replantedBreakpoints", replantedBreakpoints);
            sendResponse(reqSeq, "redefineClasses", true, body);

        } catch (Exception e) {
            sendErrorResponse(reqSeq, "redefineClasses",
                    "Scan/redefine error: " + e.getClass().getSimpleName() + ": " + e.getMessage());
        }
    }

    /**
     * Issue #370: per the JDI spec, {@code vm.redefineClasses} cancels all
     * BreakpointRequests in the redefined classes without any notification —
     * nothing re-plants them, so pre-existing breakpoints silently stop
     * firing. After each successful redefine:
     *   1. delete stale line/function BreakpointRequests still registered for
     *      the type (some VMs disable rather than remove them, which would
     *      make the idempotent re-bind checks skip the re-plant),
     *   2. plant fresh requests against the new bytecode on this same type:
     *      line breakpoints through the rule a class load uses
     *      (replantLineBreakpoints), function breakpoints through
     *      handleClassPreparedForFunctionBreakpoints.
     * A line whose bytecode became obsolete may re-verify false — that is the
     * correct surface, not suppressed here.
     *
     * @return number of line breakpoints re-planted (verified against the
     *         redefined type)
     */
    private int replantBreakpointsAfterRedefine(ReferenceType refType) {
        if (vm == null) return 0;
        String fqcn = refType.name();

        EventRequestManager erm = vm.eventRequestManager();
        List<BreakpointRequest> stale = new ArrayList<>();
        for (BreakpointRequest br : erm.breakpointRequests()) {
            try {
                if (refType.equals(br.location().declaringType())) {
                    stale.add(br);
                }
            } catch (RuntimeException e) {
                // location of a cancelled request may be unreadable — leave it
            }
        }
        for (BreakpointRequest br : stale) {
            try {
                erm.deleteEventRequest(br);
            } catch (RuntimeException e) { /* already gone */ }
        }
        if (!stale.isEmpty()) {
            log("Deleted " + stale.size() + " stale breakpoint request(s) on redefined class " + fqcn);
        }

        int replanted = replantLineBreakpoints(refType);
        // Count re-planted function breakpoints too — dropping this return
        // value made replantedBreakpoints under-report (issue #464 drive-by).
        replanted += handleClassPreparedForFunctionBreakpoints(refType);
        return replanted;
    }

    // ========== JDI Event Loop ==========

    private void startEventLoop() {
        Thread eventThread = new Thread(() -> {
            try {
                EventQueue queue = vm.eventQueue();
                while (running && vm != null) {
                    EventSet eventSet = queue.remove(); // blocks
                    boolean resume = true;

                    boolean stopped = false; // true once a stopping event (breakpoint/step/exception) is seen
                    Map<String, Object> stoppedBody = null;

                    for (Event event : eventSet) {
                        if (event instanceof BreakpointEvent) {
                            BreakpointEvent bpe = (BreakpointEvent) event;

                            // Check conditional breakpoint
                            BreakpointRequest bpr = (BreakpointRequest) bpe.request();
                            String condition = bpr != null ? (String) bpr.getProperty("condition") : null;
                            if (condition != null && !condition.isEmpty()) {
                                // Evaluate condition
                                boolean condResult = evaluateCondition(bpe.thread(), condition);
                                if (!condResult) {
                                    // Condition false, resume
                                    continue;
                                }
                            }

                            log("Breakpoint hit: " + bpe.location());
                            // Function breakpoints report their own DAP stop reason
                            boolean isFnBp = bpr != null && bpr.getProperty("jdi-fnbp-name") != null;
                            // One suspension can contain both step and breakpoint events,
                            // in either order. A stopping breakpoint takes precedence.
                            if (stoppedBody == null || "step".equals(stoppedBody.get("reason"))) {
                                stoppedBody = new HashMap<>();
                                stoppedBody.put("reason", isFnBp ? "function breakpoint" : "breakpoint");
                                stoppedBody.put("threadId", bpe.thread().uniqueID());
                            }
                            resume = false;
                            stopped = true;

                        } else if (event instanceof StepEvent) {
                            StepEvent se = (StepEvent) event;
                            // Delete the step request (one-shot)
                            vm.eventRequestManager().deleteEventRequest(se.request());
                            log("Step completed: " + se.location());
                            if (stoppedBody == null) {
                                stoppedBody = new HashMap<>();
                                stoppedBody.put("reason", "step");
                                stoppedBody.put("threadId", se.thread().uniqueID());
                            }
                            resume = false;
                            stopped = true;

                        } else if (event instanceof ClassPrepareEvent) {
                            ClassPrepareEvent cpe = (ClassPrepareEvent) event;
                            ReferenceType refType = cpe.referenceType();
                            log("Class prepared: " + refType.name());
                            handleClassPrepared(refType);
                            handleClassPreparedForFunctionBreakpoints(refType);
                            // Only resume if no stopping event was seen in this EventSet
                            if (!stopped) {
                                resume = true;
                            }

                        } else if (event instanceof VMStartEvent) {
                            // VMStartEvent represents the initial VM suspension (suspend=y).
                            // Do NOT resume — configurationDone will resume when client is ready.
                            log("VMStartEvent received, keeping VM suspended");
                            resume = false;

                        } else if (event instanceof ThreadStartEvent) {
                            ThreadStartEvent tse = (ThreadStartEvent) event;
                            sendThreadEvent("started", tse.thread().uniqueID());

                        } else if (event instanceof ThreadDeathEvent) {
                            ThreadDeathEvent tde = (ThreadDeathEvent) event;
                            sendThreadEvent("exited", tde.thread().uniqueID());

                        } else if (event instanceof VMDeathEvent) {
                            log("VM death event");
                            maybeSendExitedEvent(); // issue #368: exited before terminated
                            sendEvent("terminated", new HashMap<>());
                            running = false;
                            return;

                        } else if (event instanceof VMDisconnectEvent) {
                            log("VM disconnect event");
                            maybeSendExitedEvent(); // issue #368: exited before terminated
                            sendEvent("terminated", new HashMap<>());
                            running = false;
                            return;

                        } else if (event instanceof ExceptionEvent) {
                            ExceptionEvent ee = (ExceptionEvent) event;
                            ObjectReference exObj = ee.exception();
                            String fqcn = exObj.referenceType().name();
                            log("Exception: " + fqcn + " at " + ee.location());
                            lastException = new ExceptionStop(exObj, ee.thread().uniqueID(), ee.catchLocation() != null);
                            String message = throwableMessage(exObj);
                            Map<String, Object> body = new HashMap<>();
                            body.put("reason", "exception");
                            body.put("threadId", ee.thread().uniqueID());
                            body.put("text", fqcn);
                            body.put("description", message != null ? fqcn + ": " + message : fqcn);
                            stoppedBody = body;
                            resume = false;
                            stopped = true;
                        }
                    }

                    if (stoppedBody != null) {
                        boolean allStopped = eventSet.suspendPolicy() == EventRequest.SUSPEND_ALL;
                        stoppedBody.put("allThreadsStopped", allStopped);
                        lastStopAllThreads = allStopped;
                        sendEvent("stopped", stoppedBody);
                    }
                    if (resume) {
                        resumeEventSet(eventSet);
                    }
                }
            } catch (VMDisconnectedException e) {
                log("VM disconnected in event loop");
                maybeSendExitedEvent(); // issue #368: exited before terminated
                sendEvent("terminated", new HashMap<>());
            } catch (InterruptedException e) {
                log("Event loop interrupted");
            } catch (Exception e) {
                log("Event loop error: " + e.getMessage());
                try {
                    maybeSendExitedEvent(); // issue #368: exited before terminated
                    sendEvent("terminated", new HashMap<>());
                } catch (Exception ex) {
                    log("Failed to send terminated event: " + ex.getMessage());
                }
                running = false;
            }
        }, "jdi-event-loop");
        eventThread.setDaemon(true);
        eventThread.start();
    }

    /**
     * A class was prepared: set the line breakpoints of every source it is a
     * class of. Called for every ClassPrepareEvent, from any watch; a class
     * already bound is not bound again.
     * @return the number of line-breakpoint requests created on the type
     */
    private int handleClassPrepared(ReferenceType refType) {
        List<Map<String, Object>> events = new ArrayList<>();
        int planted;
        synchronized (lineBpLock) {
            planted = bindPrepared(refType);
            collectChanged(events);
        }
        sendBreakpointEvents(events);
        return planted;
    }

    /**
     * After a redefinition of `refType` (issue #370): its requests are gone,
     * so forget them and set them again through the same rule as a class
     * load, on the same type.
     * @return the number of line-breakpoint requests created on the type
     */
    private int replantLineBreakpoints(ReferenceType refType) {
        List<Map<String, Object>> events = new ArrayList<>();
        int planted;
        synchronized (lineBpLock) {
            for (LineSource src : lineSources.values()) {
                for (LineBp bp : src.bps) {
                    BreakpointRequest stale = bp.planted.remove(refType);
                    if (stale != null) deleteQuietly(stale);
                }
            }
            planted = bindPrepared(refType);
            collectChanged(events);
        }
        sendBreakpointEvents(events);
        return planted;
    }

    private boolean evaluateCondition(ThreadReference thread, String condition) {
        try {
            if (thread.frameCount() == 0) return true;
            // The top frame is read from the thread for every access: a method
            // call in the condition resumes the thread, and JDI invalidates
            // the frames it handed out before (issue #1547).
            final Location at = thread.frame(0).location();
            ExprEvaluator evaluator = new ExprEvaluator(condition, vm, thread, () -> {
                try {
                    StackFrame top = thread.frame(0);
                    if (!top.location().equals(at)) {
                        throw new IllegalStateException("the thread left " + at + " while its condition was evaluated");
                    }
                    return top;
                } catch (IncompatibleThreadStateException e) {
                    throw new IllegalStateException("the thread is no longer suspended", e);
                }
            });
            // No `invoking` entry here: this runs on the event thread, the only
            // thread that resumes a set the bridge does not stop on, so no
            // such resume can happen during this call. An entry would only
            // overwrite the one an evaluation on the same thread holds while
            // its call passes this breakpoint (the evaluation's entry must
            // survive this condition, whose set is resumed right after).
            Value result = evaluator.evaluate();
            return isTruthy(result);
        } catch (Exception e) {
            log("Condition evaluation error: " + e.getMessage());
            return true; // default: break on error
        }
    }

    private boolean isTruthy(Value val) {
        if (val == null) return false;
        if (val instanceof BooleanValue) return ((BooleanValue) val).value();
        if (val instanceof IntegerValue) return ((IntegerValue) val).value() != 0;
        if (val instanceof LongValue) return ((LongValue) val).value() != 0;
        return true; // objects are truthy
    }

    // ========== Helpers ==========

    private AttachingConnector findAttachConnector() {
        for (Connector c : Bootstrap.virtualMachineManager().allConnectors()) {
            if (c instanceof AttachingConnector && c.name().equals("com.sun.jdi.SocketAttach")) {
                return (AttachingConnector) c;
            }
        }
        throw new RuntimeException("SocketAttach connector not found");
    }

    /**
     * Issue #352: pick a thread worth announcing in a stopped event / worth
     * reading a stack from. Preference order:
     *   1. the thread named "main" (if it can report frames when suspended),
     *   2. the first thread that is suspended with at least one frame,
     *   3. allThreads().get(0) as a last resort (guarding the empty list).
     * Per-thread JDI state exceptions are swallowed so one bad thread never
     * hides a usable one.
     */
    private ThreadReference pickReportableThread() {
        if (vm == null) return null;
        List<ThreadReference> threads;
        try {
            threads = vm.allThreads();
        } catch (VMDisconnectedException e) {
            return null;
        }
        if (threads.isEmpty()) return null;

        ThreadReference mainThread = null;
        for (ThreadReference t : threads) {
            try {
                if ("main".equals(t.name())) {
                    mainThread = t;
                    break;
                }
            } catch (RuntimeException e) { /* skip unreadable thread */ }
        }
        if (mainThread != null) {
            try {
                if (!mainThread.isSuspended() || mainThread.frameCount() > 0) {
                    return mainThread;
                }
            } catch (IncompatibleThreadStateException e) {
                return mainThread; // state raced — still the best candidate
            } catch (RuntimeException e) { /* fall through to scan */ }
        }

        for (ThreadReference t : threads) {
            try {
                if (t.isSuspended() && t.frameCount() > 0) return t;
            } catch (IncompatibleThreadStateException e) {
                // resumed between isSuspended() and frameCount() — skip
            } catch (RuntimeException e) { /* skip unreadable thread */ }
        }
        return threads.get(0);
    }

    private ThreadReference findThread(long threadId) {
        if (vm == null) return null;
        try {
            for (ThreadReference tr : vm.allThreads()) {
                if (tr.uniqueID() == threadId) return tr;
            }
        } catch (VMDisconnectedException e) { /* VM gone */ }
        return null;
    }

    private int encodeFrameId(FrameRef frame) {
        int id = nextFrameId.getAndIncrement();
        frameIdMap.put(id, frame);
        return id;
    }

    /** The current generation of a thread: moves each time the bridge resumes it. */
    private long generationOf(long threadId) {
        Long own = threadGeneration.get(threadId);
        return own == null ? allThreadsGeneration : Math.max(allThreadsGeneration, own);
    }

    /** One thread is about to be resumed: its frame ids and references end with its stop. */
    private void threadResumed(long threadId) {
        threadGeneration.put(threadId, resumeSeq.incrementAndGet());
        forgetStale();
    }

    /** Every thread is about to be resumed. */
    private void allThreadsResumed() {
        allThreadsGeneration = resumeSeq.incrementAndGet();
        threadGeneration.clear();
        forgetStale();
    }

    /**
     * Drop entries of stops that have ended. Ids are never reused, so a dropped
     * id is still known as stale. threadGeneration is never pruned here: an
     * entry may only go where allThreadsGeneration has just taken a newer value
     * (allThreadsResumed), so generationOf(T) never goes back and an id minted
     * from an older generation stays refused. The map holds one entry per
     * thread resumed on its own since the last all-thread resume.
     */
    private void forgetStale() {
        frameIdMap.values().removeIf(f -> generationOf(f.threadId) != f.generation);
        scopeRefMap.values().removeIf(f -> generationOf(f.threadId) != f.generation);
        varRefMap.values().removeIf(o -> generationOf(o.threadId) != o.generation);
    }

    /** Every thread that holds a frame id or a reference, by uniqueID. */
    private Map<Long, ThreadReference> threadsHoldingIds() {
        Map<Long, ThreadReference> holders = new HashMap<>();
        for (FrameRef f : frameIdMap.values()) holders.put(f.threadId, f.thread);
        for (FrameRef f : scopeRefMap.values()) holders.put(f.threadId, f.thread);
        for (ObjectRef o : varRefMap.values()) holders.put(o.threadId, o.thread);
        return holders;
    }

    /**
     * Every thread is resumed: every id ends with its stop. The only place,
     * with the three below, that lets a target thread run.
     */
    private void resumeAllThreads() {
        synchronized (refLock) {
            allThreadsResumed();
            vm.resume();
        }
    }

    /** One thread is resumed: its ids end with its stop; other threads keep theirs. */
    private void resumeOneThread(ThreadReference thread) {
        synchronized (refLock) {
            threadResumed(thread.uniqueID());
            thread.resume();
        }
    }

    /**
     * Resume a set the bridge does not stop on: a class prepare, a breakpoint
     * whose condition is false. A thread ends its stop only if this resume lets
     * it run: it holds ids, it is not inside a method call of ours (the set froze
     * the call, resuming the set lets the call go on), and it is suspended once.
     * A thread held by a real stop is at 2 under a SUSPEND_ALL set and stays
     * held after it (1 -> 2 -> 1), so it keeps its ids.
     */
    private void resumeEventSet(EventSet set) {
        synchronized (refLock) {
            int policy = set.suspendPolicy();
            if (policy != EventRequest.SUSPEND_NONE) {
                Map<Long, ThreadReference> holders = threadsHoldingIds();
                if (policy == EventRequest.SUSPEND_EVENT_THREAD) {
                    holders.keySet().retainAll(eventThreads(set));
                }
                for (Map.Entry<Long, ThreadReference> holder : holders.entrySet()) {
                    if (invoking.contains(holder.getKey())) continue;
                    if (resumedBySet(holder.getValue())) threadResumed(holder.getKey());
                }
            }
            set.resume();
        }
    }

    private static boolean resumedBySet(ThreadReference thread) {
        try {
            return thread.suspendCount() == 1;
        } catch (ObjectCollectedException e) {
            return true; // the thread is gone: its ids are over too
        }
    }

    private static Set<Long> eventThreads(EventSet set) {
        Set<Long> ids = new HashSet<>();
        for (Event event : set) {
            ThreadReference thread = null;
            if (event instanceof LocatableEvent) thread = ((LocatableEvent) event).thread();
            else if (event instanceof ClassPrepareEvent) thread = ((ClassPrepareEvent) event).thread();
            else if (event instanceof ThreadStartEvent) thread = ((ThreadStartEvent) event).thread();
            else if (event instanceof ThreadDeathEvent) thread = ((ThreadDeathEvent) event).thread();
            if (thread != null) ids.add(thread.uniqueID());
        }
        return ids;
    }

    /** The VM goes away: every id ends, then the connection is closed (every thread the bridge held runs). */
    private void disposeVm() {
        synchronized (refLock) {
            allThreadsResumed();
            vm.dispose();
        }
    }

    /** A frame id's stop is over: its stack must be read again. */
    private static String staleMessage(String what) {
        return what + " belongs to an earlier stop: its thread has run since. "
            + (what.startsWith("frameId") ? "Read the stack again." : "Read the stack and scopes again.");
    }

    /** The frame a DAP frameId names, if it belongs to its thread's current stop. */
    private FrameRef liveFrameRef(int frameId) throws StaleReferenceException {
        FrameRef frame = frameIdMap.get(frameId);
        if (frame == null) {
            throw new StaleReferenceException(frameId > 0 && frameId < nextFrameId.get()
                ? staleMessage("frameId " + frameId)
                : "Invalid frame ID: " + frameId);
        }
        if (generationOf(frame.threadId) != frame.generation) {
            throw new StaleReferenceException(staleMessage("frameId " + frameId));
        }
        return frame;
    }

    /**
     * Read a frame from its thread now. JDI's StackFrame objects are not kept:
     * they become invalid when the thread resumes, an evaluation's method call
     * included. The frame must still be the one the id was given for.
     */
    private StackFrame readFrame(FrameRef ref, String what) throws StaleReferenceException, IncompatibleThreadStateException {
        // Under refLock, so this read cannot fall between the two halves of a
        // resume the event thread is making (resumeEventSet holds the lock
        // across set.resume()). JDI sends the resume before it drops each
        // thread's cached frames (VMState.thawCommand), and frameCount() reads
        // that cache unlocked: a call on this thread that passed a breakpoint
        // whose set is being resumed can return, and its next frame read see
        // the frames cached while the call was stopped inside the method.
        synchronized (refLock) {
            return readFrameLocked(ref, what);
        }
    }

    private StackFrame readFrameLocked(FrameRef ref, String what) throws StaleReferenceException, IncompatibleThreadStateException {
        if (generationOf(ref.threadId) != ref.generation) {
            throw new StaleReferenceException(staleMessage(what));
        }
        if (ref.index >= ref.thread.frameCount()) {
            throw new StaleReferenceException(what + " no longer matches its thread's stack. Read the stack again.");
        }
        StackFrame sf = ref.thread.frame(ref.index);
        Location now = sf.location();
        if (!now.equals(ref.location)) {
            // A redefinition is not a resume: the generation stays. A frame whose
            // method was redefined while it was stopped runs the old code, as an
            // obsolete method that JDI keeps no variable table for, so its locals
            // cannot be read under any id (issue #1547).
            if (now.method().isObsolete()) {
                throw new StaleReferenceException(what + " names a frame whose method was redefined (hot reload) while it was"
                    + " stopped: the frame still runs the old code, and JDI cannot read that code's locals."
                    + " Step or continue past it; other frames whose methods were not redefined still read.");
            }
            throw new StaleReferenceException(what + " no longer matches its thread's stack (the frame is now at "
                + now + "). Read the stack again.");
        }
        return sf;
    }

    /**
     * The directories a class's source file may be under (issue #1138): the
     * adapter sends the ones the launch knows as `sourceRoots`.
     */
    private void readSourceRoots(Map<String, Object> args) {
        addRoots(args.get("sourceRoots"), sourceRoots);
        addRoots(args.get("defaultPackageRoots"), defaultPackageRoots);
        log("Source roots: " + sourceRoots + "; for the default package: " + defaultPackageRoots);
    }

    private static void addRoots(Object roots, List<String> into) {
        if (!(roots instanceof List)) return;
        for (Object root : (List<?>) roots) {
            if (root instanceof String && !((String) root).isEmpty() && !into.contains(root)) {
                into.add((String) root);
            }
        }
    }

    private String resolveSourcePath(Location loc) {
        // The file a line breakpoint named for this class, by the identity
        // breakpoints bind with: the package-relative path the file declares
        // (issue #1158). Kept by that path, not by the file's base name, so
        // a class of the same name in another package, or in the default
        // package, does not borrow it.
        String knownPath = knownPathFor(loc.declaringType());
        try {
            String sourceName = loc.sourceName();
            String className = loc.declaringType().name().replace('.', '/');
            // Strip the class name to get the package path prefix
            int lastSlash = className.lastIndexOf('/');

            // The path JDI knows: relative to the source root
            // (com/acme/Helper.java, or a bare Helper.java in the default
            // package).
            String relative = lastSlash >= 0 ? className.substring(0, lastSlash + 1) + sourceName : sourceName;

            if (knownPath != null && endsWithPath(knownPath, relative)) return knownPath;

            // Only a line breakpoint set by path used to say where a class's
            // source is, so every other stop answered the relative name
            // (issue #1138). Look it up under the roots the session knows;
            // the first root it exists under wins, and the answer is kept
            // per file until another root is learnt.
            String resolved;
            // One lock for a lookup and for learning a root: a lookup that
            // walked the old roots must not store its miss after the request
            // thread has learnt a new root and emptied the cache.
            synchronized (resolvedSources) {
                resolved = resolvedSources.get(relative);
                if (resolved == null) {
                    resolved = "";
                    // A bare name is looked up only where the session points,
                    // not in every directory above it.
                    for (String root : (lastSlash >= 0 ? sourceRoots : defaultPackageRoots)) {
                        File candidate = new File(root, relative);
                        if (candidate.isFile()) {
                            resolved = candidate.getAbsolutePath();
                            break;
                        }
                    }
                    resolvedSources.put(relative, resolved);
                }
            }
            if (!resolved.isEmpty()) return resolved;

            // Under no root. A file that declares a package but sits outside
            // a package-shaped directory is still the one the breakpoint
            // named, as before.
            return knownPath != null ? knownPath : relative;
        } catch (AbsentInformationException e) {
            // No SourceFile: a source that holds the class by name says its file.
            return knownPath != null ? knownPath : loc.declaringType().name();
        }
    }

    /**
     * A line breakpoint's path, on the class it is set on, shows where that
     * class's source tree starts: the path's tail is the class's package path
     * (com/acme/Helper.java) and what precedes it is a source root (issue
     * #1138). It goes first, because the caller named a file under it. An
     * attach knows no other root unless the caller passes `sourcePaths`.
     */
    private void learnSourceRoot(ReferenceType refType, String sourcePath) {
        if (sourcePath == null) return;
        try {
            String typeName = refType.name();
            String relative = sourceKeyOf(refType);
            if (relative == null) return; // No source name on this class: nothing to learn from it.
            // Root plus separator plus tail: a path that is only the tail has no root to give.
            if (sourcePath.length() <= relative.length() + 1 || !endsWithPath(sourcePath, relative)) return;
            String root = sourcePath.substring(0, sourcePath.length() - relative.length() - 1);
            synchronized (resolvedSources) {
                if (!sourceRoots.isEmpty() && root.equals(sourceRoots.get(0)) &&
                        !defaultPackageRoots.isEmpty() && root.equals(defaultPackageRoots.get(0))) return;
                // A configured root may already be known, but the caller's
                // breakpoint now identifies it as the active source tree.
                // Promote it even then, ahead of other versions of the same
                // package, and forget lookups cached under the old priority.
                sourceRoots.remove(root);
                sourceRoots.add(0, root);
                defaultPackageRoots.remove(root);
                defaultPackageRoots.add(0, root);
                resolvedSources.clear();
            }
            log("Source root learnt from a breakpoint on " + typeName + ": " + root);
        } catch (ObjectCollectedException e) {
            // Unloaded meanwhile: nothing to learn from it.
        }
    }

    /**
     * Whether `path` ends with the root-relative `relative` as whole path
     * segments: separators aside, and case aside where the file system
     * ignores it.
     */
    private static boolean endsWithPath(String path, String relative) {
        String normal = path.replace('\\', '/');
        int start = normal.length() - relative.length();
        if (start < 0) return false;
        boolean ignoreCase = File.separatorChar == '\\';
        if (!normal.regionMatches(ignoreCase, start, relative, 0, relative.length())) return false;
        return start == 0 || normal.charAt(start - 1) == '/';
    }

    /**
     * Issue #368: emit a DAP 'exited' event carrying the debuggee's real exit
     * code, at most once, BEFORE the corresponding 'terminated' event.
     * Launch mode only — in attach mode ({@code launchedProcess == null}) we
     * never owned the process and never fabricate a code. Waits briefly for
     * the process to finish (VMDeath can arrive slightly before OS-level
     * process exit); if it is still running (e.g. detach), no event is sent.
     */
    private void maybeSendExitedEvent() {
        Process proc = launchedProcess;
        if (proc == null) return; // attach mode (or already cleaned up)
        synchronized (exitedLock) {
            if (exitedSent) return;
            Integer code = targetExitCode; // stored by target-exit-watcher
            if (code == null) {
                try {
                    if (proc.waitFor(2, TimeUnit.SECONDS)) {
                        code = proc.exitValue();
                    }
                } catch (InterruptedException e) {
                    Thread.currentThread().interrupt();
                }
            }
            if (code == null) return; // process still alive — no code to report
            exitedSent = true;
            sendEvent("exited", mapOf("exitCode", code));
        }
    }

    // synchronized so the shutdown-hook thread and the disconnect/terminate
    // handlers can't race when the proxy is shutting down rapidly.
    private synchronized void cleanup() {
        lastException = null;
        if (vm != null) {
            try {
                disposeVm();
            } catch (Exception e) { /* ignore */ }
            vm = null;
        }
        if (launchedProcess != null) {
            try {
                launchedProcess.destroyForcibly();
            } catch (Exception e) { /* ignore */ }
            launchedProcess = null;
        }
    }

    private String findJava() {
        String javaHome = System.getenv("JAVA_HOME");
        if (javaHome != null) {
            File javaExe = new File(javaHome, "bin/java");
            if (javaExe.canExecute()) return javaExe.getAbsolutePath();
        }
        return "java";
    }

    private String stepCommandName(int depth) {
        switch (depth) {
            case StepRequest.STEP_OVER: return "next";
            case StepRequest.STEP_INTO: return "stepIn";
            case StepRequest.STEP_OUT: return "stepOut";
            default: return "step";
        }
    }

    // ========== DAP Message Construction ==========

    private void sendResponse(int reqSeq, String command, boolean success, Map<String, Object> body) {
        Map<String, Object> resp = new HashMap<>();
        resp.put("seq", seq.getAndIncrement());
        resp.put("type", "response");
        resp.put("request_seq", reqSeq);
        resp.put("success", success);
        resp.put("command", command);
        resp.put("body", body);
        sendDapMessage(resp);
    }

    private void sendErrorResponse(int reqSeq, String command, String message) {
        Map<String, Object> body = new HashMap<>();
        Map<String, Object> error = new HashMap<>();
        error.put("id", 1);
        error.put("format", message);
        body.put("error", error);

        Map<String, Object> resp = new HashMap<>();
        resp.put("seq", seq.getAndIncrement());
        resp.put("type", "response");
        resp.put("request_seq", reqSeq);
        resp.put("success", false);
        resp.put("command", command);
        resp.put("message", message);
        resp.put("body", body);
        sendDapMessage(resp);
    }

    private void sendEvent(String event, Map<String, Object> body) {
        Map<String, Object> evt = new HashMap<>();
        evt.put("seq", seq.getAndIncrement());
        evt.put("type", "event");
        evt.put("event", event);
        evt.put("body", body);
        sendDapMessage(evt);
    }

    private void sendStoppedEvent(String reason, long threadId) {
        sendStoppedEvent(reason, threadId, true);
    }

    private void sendStoppedEvent(String reason, long threadId, boolean allThreadsStopped) {
        lastStopAllThreads = allThreadsStopped;
        Map<String, Object> body = new HashMap<>();
        body.put("reason", reason);
        body.put("threadId", threadId);
        body.put("allThreadsStopped", allThreadsStopped);
        sendEvent("stopped", body);
    }

    private void sendThreadEvent(String reason, long threadId) {
        Map<String, Object> body = new HashMap<>();
        body.put("reason", reason);
        body.put("threadId", threadId);
        sendEvent("thread", body);
    }

    private void sendOutputEvent(String category, String output) {
        Map<String, Object> body = new HashMap<>();
        body.put("category", category);
        body.put("output", output);
        sendEvent("output", body);
    }

    // ========== Minimal JSON Parser/Writer (no deps) ==========

    @SuppressWarnings("unchecked")
    private Map<String, Object> parseJson(String json) {
        return (Map<String, Object>) new JsonParser(json).parseValue();
    }

    private String toJson(Object obj) {
        StringBuilder sb = new StringBuilder();
        writeJson(sb, obj);
        return sb.toString();
    }

    @SuppressWarnings("unchecked")
    private void writeJson(StringBuilder sb, Object obj) {
        if (obj == null) {
            sb.append("null");
        } else if (obj instanceof Boolean) {
            sb.append(obj);
        } else if (obj instanceof Number) {
            // Avoid scientific notation for integers
            if (obj instanceof Double || obj instanceof Float) {
                double d = ((Number) obj).doubleValue();
                if (d == Math.floor(d) && !Double.isInfinite(d)) {
                    sb.append((long) d);
                } else {
                    sb.append(d);
                }
            } else {
                sb.append(obj);
            }
        } else if (obj instanceof String) {
            sb.append('"');
            String s = (String) obj;
            for (int i = 0; i < s.length(); i++) {
                char c = s.charAt(i);
                switch (c) {
                    case '"': sb.append("\\\""); break;
                    case '\\': sb.append("\\\\"); break;
                    case '\n': sb.append("\\n"); break;
                    case '\r': sb.append("\\r"); break;
                    case '\t': sb.append("\\t"); break;
                    default:
                        if (c < 0x20) {
                            sb.append(String.format("\\u%04x", (int) c));
                        } else {
                            sb.append(c);
                        }
                }
            }
            sb.append('"');
        } else if (obj instanceof Map) {
            sb.append('{');
            boolean first = true;
            for (Map.Entry<?, ?> entry : ((Map<?, ?>) obj).entrySet()) {
                if (!first) sb.append(',');
                first = false;
                writeJson(sb, String.valueOf(entry.getKey()));
                sb.append(':');
                writeJson(sb, entry.getValue());
            }
            sb.append('}');
        } else if (obj instanceof List) {
            sb.append('[');
            boolean first = true;
            for (Object item : (List<?>) obj) {
                if (!first) sb.append(',');
                first = false;
                writeJson(sb, item);
            }
            sb.append(']');
        } else {
            sb.append('"');
            sb.append(obj.toString().replace("\"", "\\\""));
            sb.append('"');
        }
    }

    // ========== Expression Evaluator ==========

    /**
     * Recursive descent expression evaluator using JDI.
     * Evaluates Java-like expressions in the context of a suspended thread.
     *
     * Supported: literals, variables, this, chained field access, method calls,
     * array indexing, arithmetic (+,-,*,/,%), string concat, comparisons,
     * boolean operators (&&, ||, !), unary (-, !), grouping.
     */
    private static class ExprEvaluator {

        // --- Token types ---
        enum TT {
            INTEGER, LONG, FLOAT, DOUBLE, STRING, CHAR,
            TRUE, FALSE, NULL, THIS, INSTANCEOF,
            IDENT,
            PLUS, MINUS, STAR, SLASH, PERCENT,
            EQ, NEQ, LT, GT, LEQ, GEQ,
            AND, OR, NOT,
            DOT, LPAREN, RPAREN, LBRACKET, RBRACKET, COMMA,
            EOF
        }

        static class Token {
            final TT type;
            final String text;
            final int pos;
            Token(TT type, String text, int pos) {
                this.type = type; this.text = text; this.pos = pos;
            }
        }

        private final String source;
        private final List<Token> tokens;
        private int current;
        private final VirtualMachine vm;
        private final ThreadReference thread;
        /**
         * The frame, read from the thread at each access: a method call
         * resumes the thread for the call, and JDI invalidates every
         * StackFrame taken before it (issue #1547). Never cache its result.
         */
        private final java.util.function.Supplier<StackFrame> frameSource;

        ExprEvaluator(String expression, VirtualMachine vm, ThreadReference thread, java.util.function.Supplier<StackFrame> frameSource) {
            this.source = expression;
            this.vm = vm;
            this.thread = thread;
            this.frameSource = frameSource;
            this.tokens = tokenize(expression);
            this.current = 0;
        }

        private StackFrame frame() {
            return frameSource.get();
        }

        /** Evaluate the expression and return a JDI Value (null for Java null). */
        Value evaluate() {
            Value result = parseExpression();
            if (peek().type != TT.EOF) {
                throw error("Unexpected token after expression: " + peek().text);
            }
            return result;
        }

        // ---- Tokenizer ----

        private List<Token> tokenize(String src) {
            List<Token> toks = new ArrayList<>();
            int i = 0;
            int len = src.length();

            while (i < len) {
                char c = src.charAt(i);

                // Skip whitespace
                if (Character.isWhitespace(c)) { i++; continue; }

                // Numbers
                if (Character.isDigit(c) || (c == '.' && i + 1 < len && Character.isDigit(src.charAt(i + 1)))) {
                    int start = i;
                    boolean isFloat = false;
                    // Hex or binary prefix
                    if (c == '0' && i + 1 < len && (src.charAt(i + 1) == 'x' || src.charAt(i + 1) == 'X')) {
                        i += 2;
                        while (i < len && isHexDigit(src.charAt(i))) i++;
                    } else if (c == '0' && i + 1 < len && (src.charAt(i + 1) == 'b' || src.charAt(i + 1) == 'B')) {
                        i += 2;
                        while (i < len && (src.charAt(i) == '0' || src.charAt(i) == '1')) i++;
                    } else {
                        while (i < len && Character.isDigit(src.charAt(i))) i++;
                        if (i < len && src.charAt(i) == '.') {
                            isFloat = true; i++;
                            while (i < len && Character.isDigit(src.charAt(i))) i++;
                        }
                        // Scientific notation
                        if (i < len && (src.charAt(i) == 'e' || src.charAt(i) == 'E')) {
                            isFloat = true; i++;
                            if (i < len && (src.charAt(i) == '+' || src.charAt(i) == '-')) i++;
                            while (i < len && Character.isDigit(src.charAt(i))) i++;
                        }
                    }
                    // Suffix
                    if (i < len && (src.charAt(i) == 'L' || src.charAt(i) == 'l')) {
                        i++;
                        toks.add(new Token(TT.LONG, src.substring(start, i), start));
                    } else if (i < len && (src.charAt(i) == 'f' || src.charAt(i) == 'F')) {
                        i++;
                        toks.add(new Token(TT.FLOAT, src.substring(start, i), start));
                    } else if (i < len && (src.charAt(i) == 'd' || src.charAt(i) == 'D')) {
                        i++;
                        toks.add(new Token(TT.DOUBLE, src.substring(start, i), start));
                    } else if (isFloat) {
                        toks.add(new Token(TT.DOUBLE, src.substring(start, i), start));
                    } else {
                        toks.add(new Token(TT.INTEGER, src.substring(start, i), start));
                    }
                    continue;
                }

                // Strings
                if (c == '"') {
                    int start = i; i++;
                    StringBuilder sb = new StringBuilder();
                    while (i < len && src.charAt(i) != '"') {
                        if (src.charAt(i) == '\\' && i + 1 < len) {
                            i++;
                            switch (src.charAt(i)) {
                                case 'n': sb.append('\n'); break;
                                case 't': sb.append('\t'); break;
                                case 'r': sb.append('\r'); break;
                                case '\\': sb.append('\\'); break;
                                case '"': sb.append('"'); break;
                                case '\'': sb.append('\''); break;
                                default: sb.append(src.charAt(i));
                            }
                        } else {
                            sb.append(src.charAt(i));
                        }
                        i++;
                    }
                    if (i < len) i++; // consume closing "
                    toks.add(new Token(TT.STRING, sb.toString(), start));
                    continue;
                }

                // Chars
                if (c == '\'') {
                    int start = i; i++;
                    char ch;
                    if (i < len && src.charAt(i) == '\\' && i + 1 < len) {
                        i++;
                        switch (src.charAt(i)) {
                            case 'n': ch = '\n'; break;
                            case 't': ch = '\t'; break;
                            case 'r': ch = '\r'; break;
                            case '\\': ch = '\\'; break;
                            case '\'': ch = '\''; break;
                            default: ch = src.charAt(i);
                        }
                    } else if (i < len) {
                        ch = src.charAt(i);
                    } else {
                        throw new RuntimeException("Unterminated char literal at " + start);
                    }
                    i++;
                    if (i < len && src.charAt(i) == '\'') i++; // consume closing '
                    toks.add(new Token(TT.CHAR, String.valueOf(ch), start));
                    continue;
                }

                // Identifiers and keywords
                if (Character.isJavaIdentifierStart(c)) {
                    int start = i;
                    while (i < len && Character.isJavaIdentifierPart(src.charAt(i))) i++;
                    String word = src.substring(start, i);
                    TT type;
                    switch (word) {
                        case "true": type = TT.TRUE; break;
                        case "false": type = TT.FALSE; break;
                        case "null": type = TT.NULL; break;
                        case "this": type = TT.THIS; break;
                        case "instanceof": type = TT.INSTANCEOF; break;
                        default: type = TT.IDENT;
                    }
                    toks.add(new Token(type, word, start));
                    continue;
                }

                // Two-char operators
                if (i + 1 < len) {
                    String two = src.substring(i, i + 2);
                    TT tt = null;
                    switch (two) {
                        case "==": tt = TT.EQ; break;
                        case "!=": tt = TT.NEQ; break;
                        case "<=": tt = TT.LEQ; break;
                        case ">=": tt = TT.GEQ; break;
                        case "&&": tt = TT.AND; break;
                        case "||": tt = TT.OR; break;
                    }
                    if (tt != null) {
                        toks.add(new Token(tt, two, i));
                        i += 2;
                        continue;
                    }
                }

                // Single-char operators
                TT tt = null;
                switch (c) {
                    case '+': tt = TT.PLUS; break;
                    case '-': tt = TT.MINUS; break;
                    case '*': tt = TT.STAR; break;
                    case '/': tt = TT.SLASH; break;
                    case '%': tt = TT.PERCENT; break;
                    case '<': tt = TT.LT; break;
                    case '>': tt = TT.GT; break;
                    case '!': tt = TT.NOT; break;
                    case '.': tt = TT.DOT; break;
                    case '(': tt = TT.LPAREN; break;
                    case ')': tt = TT.RPAREN; break;
                    case '[': tt = TT.LBRACKET; break;
                    case ']': tt = TT.RBRACKET; break;
                    case ',': tt = TT.COMMA; break;
                }
                if (tt != null) {
                    toks.add(new Token(tt, String.valueOf(c), i));
                    i++;
                    continue;
                }

                throw new RuntimeException("Unexpected character '" + c + "' at position " + i);
            }

            toks.add(new Token(TT.EOF, "", len));
            return toks;
        }

        private boolean isHexDigit(char c) {
            return (c >= '0' && c <= '9') || (c >= 'a' && c <= 'f') || (c >= 'A' && c <= 'F');
        }

        // ---- Token helpers ----

        private Token peek() { return tokens.get(current); }
        private Token advance() { return tokens.get(current++); }
        private boolean check(TT type) { return peek().type == type; }

        private boolean match(TT... types) {
            for (TT t : types) {
                if (check(t)) { advance(); return true; }
            }
            return false;
        }

        private Token expect(TT type, String msg) {
            if (check(type)) return advance();
            throw error(msg + ", got '" + peek().text + "'");
        }

        private RuntimeException error(String msg) {
            Token t = current < tokens.size() ? tokens.get(current) : null;
            int pos = t != null ? t.pos : source.length();
            return new RuntimeException(msg + " (at position " + pos + " in: " + source + ")");
        }

        // ---- Parser (one method per precedence level) ----

        private Value parseExpression() { return parseOr(); }

        // Known limitation: this evaluator fuses parsing and evaluation, so the
        // right-hand operand of || and && is always evaluated to consume its
        // tokens even when Java's short-circuit semantics would skip it. Any
        // side effects (e.g. method calls) in a short-circuited RHS still occur,
        // unlike real Java. The final boolean result returned is still correct.
        private Value parseOr() {
            Value left = parseAnd();
            while (match(TT.OR)) {
                boolean l = toBoolean(left);
                Value right = parseAnd(); // always parse to consume tokens
                if (l) {
                    left = vm.mirrorOf(true); // short-circuit: left is truthy
                } else {
                    left = vm.mirrorOf(toBoolean(right));
                }
            }
            return left;
        }

        // Known limitation: see parseOr() above -- the RHS of && is always
        // evaluated (for side effects too) even when short-circuited.
        private Value parseAnd() {
            Value left = parseEquality();
            while (match(TT.AND)) {
                boolean l = toBoolean(left);
                Value right = parseEquality(); // always parse to consume tokens
                if (!l) {
                    left = vm.mirrorOf(false); // short-circuit: left is falsy
                } else {
                    left = vm.mirrorOf(toBoolean(right));
                }
            }
            return left;
        }

        private Value parseEquality() {
            Value left = parseComparison();
            while (check(TT.EQ) || check(TT.NEQ)) {
                TT op = advance().type;
                Value right = parseComparison();
                left = vm.mirrorOf(performEquality(left, op, right));
            }
            return left;
        }

        private Value parseComparison() {
            Value left = parseAddition();
            while (check(TT.LT) || check(TT.GT) || check(TT.LEQ) || check(TT.GEQ) || check(TT.INSTANCEOF)) {
                if (check(TT.INSTANCEOF)) {
                    advance();
                    // Read type name (may be dotted: java.lang.String)
                    StringBuilder typeName = new StringBuilder();
                    typeName.append(expect(TT.IDENT, "Expected type name after instanceof").text);
                    while (check(TT.DOT)) {
                        advance();
                        typeName.append('.').append(expect(TT.IDENT, "Expected type name").text);
                    }
                    left = vm.mirrorOf(performInstanceof(left, typeName.toString()));
                } else {
                    TT op = advance().type;
                    Value right = parseAddition();
                    left = vm.mirrorOf(performComparison(left, op, right));
                }
            }
            return left;
        }

        private Value parseAddition() {
            Value left = parseMultiplication();
            while (check(TT.PLUS) || check(TT.MINUS)) {
                TT op = advance().type;
                Value right = parseMultiplication();
                left = performArithmetic(left, op, right);
            }
            return left;
        }

        private Value parseMultiplication() {
            Value left = parseUnary();
            while (check(TT.STAR) || check(TT.SLASH) || check(TT.PERCENT)) {
                TT op = advance().type;
                Value right = parseUnary();
                left = performArithmetic(left, op, right);
            }
            return left;
        }

        private Value parseUnary() {
            if (match(TT.NOT)) {
                Value v = parseUnary();
                return vm.mirrorOf(!toBoolean(v));
            }
            if (match(TT.MINUS)) {
                Value v = parseUnary();
                v = unbox(v);
                if (v instanceof IntegerValue) return vm.mirrorOf(-((IntegerValue) v).value());
                if (v instanceof LongValue) return vm.mirrorOf(-((LongValue) v).value());
                if (v instanceof FloatValue) return vm.mirrorOf(-((FloatValue) v).value());
                if (v instanceof DoubleValue) return vm.mirrorOf(-((DoubleValue) v).value());
                throw error("Cannot negate non-numeric value");
            }
            return parsePostfix();
        }

        private Value parsePostfix() {
            Value result = parsePrimary();

            while (true) {
                if (match(TT.DOT)) {
                    Token name = expect(TT.IDENT, "Expected field or method name after '.'");
                    if (check(TT.LPAREN)) {
                        advance(); // consume '('
                        List<Value> args = parseArgList();
                        expect(TT.RPAREN, "Expected ')' after method arguments");
                        result = invokeMethod(result, name.text, args);
                    } else {
                        result = accessField(result, name.text);
                    }
                } else if (match(TT.LBRACKET)) {
                    Value index = parseExpression();
                    expect(TT.RBRACKET, "Expected ']' after array index");
                    result = arrayAccess(result, index);
                } else {
                    break;
                }
            }
            return result;
        }

        private Value parsePrimary() {
            Token t = peek();
            switch (t.type) {
                case INTEGER: {
                    advance();
                    String text = t.text;
                    if (text.startsWith("0x") || text.startsWith("0X")) {
                        return vm.mirrorOf(Integer.parseUnsignedInt(text.substring(2), 16));
                    } else if (text.startsWith("0b") || text.startsWith("0B")) {
                        return vm.mirrorOf(Integer.parseUnsignedInt(text.substring(2), 2));
                    }
                    return vm.mirrorOf(Integer.parseInt(text));
                }
                case LONG: {
                    advance();
                    String text = t.text;
                    // Strip L/l suffix
                    text = text.substring(0, text.length() - 1);
                    if (text.startsWith("0x") || text.startsWith("0X")) {
                        return vm.mirrorOf(Long.parseUnsignedLong(text.substring(2), 16));
                    } else if (text.startsWith("0b") || text.startsWith("0B")) {
                        return vm.mirrorOf(Long.parseUnsignedLong(text.substring(2), 2));
                    }
                    return vm.mirrorOf(Long.parseLong(text));
                }
                case FLOAT: {
                    advance();
                    return vm.mirrorOf(Float.parseFloat(t.text));
                }
                case DOUBLE: {
                    advance();
                    return vm.mirrorOf(Double.parseDouble(t.text));
                }
                case STRING: {
                    advance();
                    return vm.mirrorOf(t.text);
                }
                case CHAR: {
                    advance();
                    return vm.mirrorOf(t.text.charAt(0));
                }
                case TRUE: { advance(); return vm.mirrorOf(true); }
                case FALSE: { advance(); return vm.mirrorOf(false); }
                case NULL: { advance(); return null; }
                case THIS: {
                    advance();
                    ObjectReference thisObj = frame().thisObject();
                    if (thisObj == null) throw error("'this' not available in static context");
                    return thisObj;
                }
                case IDENT: {
                    advance();
                    String name = t.text;
                    if (check(TT.LPAREN)) {
                        // Bare method call: this.method() or static method
                        advance(); // consume '('
                        List<Value> args = parseArgList();
                        expect(TT.RPAREN, "Expected ')'");
                        ObjectReference thisRef = frame().thisObject();
                        if (thisRef != null) {
                            return invokeMethod(thisRef, name, args);
                        } else {
                            return invokeStaticMethod(
                                frame().location().declaringType().name(), name, args);
                        }
                    }
                    return resolveVariable(name);
                }
                case LPAREN: {
                    advance();
                    Value val = parseExpression();
                    expect(TT.RPAREN, "Expected ')'");
                    return val;
                }
                default:
                    throw error("Unexpected token: " + t.text);
            }
        }

        private List<Value> parseArgList() {
            List<Value> args = new ArrayList<>();
            if (!check(TT.RPAREN)) {
                args.add(parseExpression());
                while (match(TT.COMMA)) {
                    args.add(parseExpression());
                }
            }
            return args;
        }

        // ---- JDI helpers ----

        private Value resolveVariable(String name) {
            // 1. Local variable
            try {
                LocalVariable lv = frame().visibleVariableByName(name);
                if (lv != null) return frame().getValue(lv);
            } catch (AbsentInformationException e) { /* fall through */ }

            // 2. 'this' field
            ObjectReference thisObj = frame().thisObject();
            if (thisObj != null) {
                Field f = thisObj.referenceType().fieldByName(name);
                if (f != null) return thisObj.getValue(f);
            }

            // 3. Static field of enclosing class
            ReferenceType enclosing = frame().location().declaringType();
            Field sf = enclosing.fieldByName(name);
            if (sf != null && sf.isStatic()) return enclosing.getValue(sf);

            throw error("Cannot resolve variable: " + name);
        }

        private Value accessField(Value target, String fieldName) {
            if (target == null) throw error("Cannot access field '" + fieldName + "' on null");

            // array.length
            if (target instanceof ArrayReference && "length".equals(fieldName)) {
                return vm.mirrorOf(((ArrayReference) target).length());
            }

            if (!(target instanceof ObjectReference)) {
                throw error("Cannot access field '" + fieldName + "' on primitive value");
            }

            ObjectReference obj = (ObjectReference) target;

            // String.length() is common but 'length' is not a field — handle as special case
            Field field = obj.referenceType().fieldByName(fieldName);
            if (field == null) {
                throw error("No field '" + fieldName + "' on type " + obj.referenceType().name());
            }
            return obj.getValue(field);
        }

        private Value invokeMethod(Value target, String methodName, List<Value> args) {
            if (target == null) throw error("Cannot invoke '" + methodName + "()' on null");
            if (!(target instanceof ObjectReference)) {
                throw error("Cannot invoke method on primitive value");
            }

            ObjectReference obj = (ObjectReference) target;
            ReferenceType type = obj.referenceType();
            List<Method> candidates = type.methodsByName(methodName);

            if (candidates.isEmpty()) {
                throw error("No method '" + methodName + "' on type " + type.name());
            }

            // Filter by argument count
            List<Method> matching = new ArrayList<>();
            for (Method m : candidates) {
                try {
                    if (m.argumentTypeNames().size() == args.size()) {
                        matching.add(m);
                    }
                } catch (Exception e) { /* skip */ }
            }

            if (matching.isEmpty()) {
                throw error("No method '" + methodName + "' on " + type.name()
                    + " accepting " + args.size() + " argument(s)");
            }

            // If multiple matches, try best-effort type matching
            Method method = matching.size() == 1 ? matching.get(0) : bestMatch(matching, args);

            try {
                return obj.invokeMethod(thread, method, args, ObjectReference.INVOKE_SINGLE_THREADED);
            } catch (InvocationException ie) {
                ObjectReference ex = ie.exception();
                throw error("Method '" + methodName + "' threw " + ex.referenceType().name());
            } catch (Exception e) {
                throw error("Error invoking '" + methodName + "': " + e.getMessage());
            }
        }

        private Value invokeStaticMethod(String className, String methodName, List<Value> args) {
            List<ReferenceType> types = vm.classesByName(className);
            if (types.isEmpty()) {
                throw error("Class not found: " + className);
            }
            ReferenceType type = types.get(0);
            List<Method> candidates = type.methodsByName(methodName);
            List<Method> matching = new ArrayList<>();
            for (Method m : candidates) {
                try {
                    if (m.isStatic() && m.argumentTypeNames().size() == args.size()) {
                        matching.add(m);
                    }
                } catch (Exception e) { /* skip */ }
            }
            if (matching.isEmpty()) {
                throw error("No static method '" + methodName + "' on " + className
                    + " accepting " + args.size() + " argument(s)");
            }
            Method method = matching.size() == 1 ? matching.get(0) : bestMatch(matching, args);
            try {
                if (type instanceof ClassType) {
                    return ((ClassType) type).invokeMethod(thread, method, args, ObjectReference.INVOKE_SINGLE_THREADED);
                }
                throw error("Cannot invoke static method on non-class type: " + type.name());
            } catch (InvocationException ie) {
                throw error("Static method '" + methodName + "' threw " + ie.exception().referenceType().name());
            } catch (Exception e) {
                throw error("Error invoking static '" + methodName + "': " + e.getMessage());
            }
        }

        /** Best-effort overload resolution: pick the first method whose arg types are compatible. */
        private Method bestMatch(List<Method> methods, List<Value> args) {
            for (Method m : methods) {
                try {
                    List<String> paramTypes = m.argumentTypeNames();
                    boolean compatible = true;
                    for (int i = 0; i < args.size(); i++) {
                        if (!isAssignable(args.get(i), paramTypes.get(i))) {
                            compatible = false;
                            break;
                        }
                    }
                    if (compatible) return m;
                } catch (Exception e) { /* skip */ }
            }
            return methods.get(0); // fallback: just try the first
        }

        private boolean isAssignable(Value arg, String paramTypeName) {
            if (arg == null) {
                // null is assignable to any reference type
                return !isPrimitiveTypeName(paramTypeName);
            }
            String argType = arg.type().name();
            if (argType.equals(paramTypeName)) return true;

            // Primitive widening
            if (arg instanceof PrimitiveValue) {
                return isWidenable(argType, paramTypeName);
            }

            // Auto-boxing
            String boxed = boxedName(paramTypeName);
            if (boxed != null && argType.equals(boxed)) return true;
            String unboxed = unboxedName(paramTypeName);
            if (unboxed != null && argType.equals(unboxed)) return true;

            // Subtype check
            if (arg instanceof ObjectReference) {
                ReferenceType argRefType = ((ObjectReference) arg).referenceType();
                try {
                    // Check if arg's type can be assigned to param type
                    List<ReferenceType> paramTypes = vm.classesByName(paramTypeName);
                    if (!paramTypes.isEmpty()) {
                        ReferenceType paramRefType = paramTypes.get(0);
                        return isSubtypeOf(argRefType, paramRefType);
                    }
                } catch (Exception e) { /* fall through */ }
            }

            return false;
        }

        private boolean isSubtypeOf(ReferenceType sub, ReferenceType sup) {
            if (sub.equals(sup)) return true;
            if (sub instanceof ClassType) {
                ClassType ct = (ClassType) sub;
                // Check interfaces (recurse to cover interface-extends-interface)
                for (InterfaceType iface : ct.interfaces()) {
                    if (isSubtypeOf(iface, sup)) return true;
                }
                // Check superclass
                ClassType superClass = ct.superclass();
                if (superClass != null) return isSubtypeOf(superClass, sup);
            } else if (sub instanceof InterfaceType) {
                InterfaceType it = (InterfaceType) sub;
                for (InterfaceType superIface : it.superinterfaces()) {
                    if (isSubtypeOf(superIface, sup)) return true;
                }
            }
            return false;
        }

        private Value arrayAccess(Value target, Value index) {
            if (target == null) throw error("Cannot index null");
            if (!(target instanceof ArrayReference)) {
                throw error("Cannot index non-array type: " + target.type().name());
            }
            index = unbox(index);
            if (!(index instanceof IntegerValue || index instanceof LongValue
                  || index instanceof ShortValue || index instanceof ByteValue)) {
                throw error("Array index must be an integer");
            }
            int i = (int) toLong(index);
            ArrayReference arr = (ArrayReference) target;
            if (i < 0 || i >= arr.length()) {
                throw error("Array index out of bounds: " + i + " (length " + arr.length() + ")");
            }
            return arr.getValue(i);
        }

        // ---- Arithmetic ----

        private Value performArithmetic(Value left, TT op, Value right) {
            // Unbox if needed
            Value ul = unbox(left), ur = unbox(right);

            // String concatenation
            if (op == TT.PLUS && (isStringLike(left) || isStringLike(right))) {
                return vm.mirrorOf(valueToString(left) + valueToString(right));
            }

            if (!isNumeric(ul) || !isNumeric(ur)) {
                throw error("Arithmetic requires numeric operands");
            }

            if (isFloatingPoint(ul) || isFloatingPoint(ur)) {
                double l = toDouble(ul), r = toDouble(ur);
                double res;
                switch (op) {
                    case PLUS: res = l + r; break;
                    case MINUS: res = l - r; break;
                    case STAR: res = l * r; break;
                    case SLASH: res = l / r; break;
                    case PERCENT: res = l % r; break;
                    default: throw error("Unknown arithmetic operator");
                }
                return vm.mirrorOf(res);
            } else {
                long l = toLong(ul), r = toLong(ur);
                long res;
                switch (op) {
                    case PLUS: res = l + r; break;
                    case MINUS: res = l - r; break;
                    case STAR: res = l * r; break;
                    case SLASH:
                        if (r == 0) throw error("Division by zero");
                        res = l / r; break;
                    case PERCENT:
                        if (r == 0) throw error("Division by zero");
                        res = l % r; break;
                    default: throw error("Unknown arithmetic operator");
                }
                // Preserve int type if both operands were int-sized
                if (ul instanceof IntegerValue && ur instanceof IntegerValue) {
                    return vm.mirrorOf((int) res);
                }
                return vm.mirrorOf(res);
            }
        }

        private boolean performEquality(Value left, TT op, Value right) {
            boolean eq;
            if (left == null && right == null) {
                eq = true;
            } else if (left == null || right == null) {
                eq = false;
            } else {
                Value ul = unbox(left), ur = unbox(right);
                if (isNumeric(ul) && isNumeric(ur)) {
                    if (isFloatingPoint(ul) || isFloatingPoint(ur)) {
                        eq = toDouble(ul) == toDouble(ur);
                    } else {
                        eq = toLong(ul) == toLong(ur);
                    }
                } else if (ul instanceof BooleanValue && ur instanceof BooleanValue) {
                    eq = ((BooleanValue) ul).value() == ((BooleanValue) ur).value();
                } else if (ul instanceof CharValue && ur instanceof CharValue) {
                    eq = ((CharValue) ul).value() == ((CharValue) ur).value();
                } else if (left instanceof ObjectReference && right instanceof ObjectReference) {
                    // Reference equality (Java == semantics)
                    eq = ((ObjectReference) left).uniqueID() == ((ObjectReference) right).uniqueID();
                } else {
                    eq = false;
                }
            }
            return op == TT.EQ ? eq : !eq;
        }

        private boolean performComparison(Value left, TT op, Value right) {
            Value ul = unbox(left), ur = unbox(right);
            if (!isNumeric(ul) || !isNumeric(ur)) {
                throw error("Comparison requires numeric operands");
            }
            int cmp;
            if (isFloatingPoint(ul) || isFloatingPoint(ur)) {
                cmp = Double.compare(toDouble(ul), toDouble(ur));
            } else {
                cmp = Long.compare(toLong(ul), toLong(ur));
            }
            switch (op) {
                case LT: return cmp < 0;
                case GT: return cmp > 0;
                case LEQ: return cmp <= 0;
                case GEQ: return cmp >= 0;
                default: throw error("Unknown comparison operator");
            }
        }

        private boolean performInstanceof(Value left, String typeName) {
            if (left == null) return false;
            if (!(left instanceof ObjectReference)) return false;
            ReferenceType objType = ((ObjectReference) left).referenceType();
            // Check by name match or subtype
            if (objType.name().equals(typeName)) return true;
            List<ReferenceType> targetTypes = vm.classesByName(typeName);
            if (targetTypes.isEmpty()) {
                // Try simple name match against loaded classes
                for (ReferenceType rt : vm.allClasses()) {
                    if (rt.name().endsWith("." + typeName) || rt.name().equals(typeName)) {
                        targetTypes = Collections.singletonList(rt);
                        break;
                    }
                }
            }
            if (targetTypes.isEmpty()) return false;
            return isSubtypeOf(objType, targetTypes.get(0));
        }

        // ---- Unboxing ----

        private Value unbox(Value v) {
            if (v == null || v instanceof PrimitiveValue) return v;
            if (!(v instanceof ObjectReference)) return v;
            ObjectReference obj = (ObjectReference) v;
            String typeName = obj.referenceType().name();
            String method;
            switch (typeName) {
                case "java.lang.Integer": method = "intValue"; break;
                case "java.lang.Long": method = "longValue"; break;
                case "java.lang.Float": method = "floatValue"; break;
                case "java.lang.Double": method = "doubleValue"; break;
                case "java.lang.Boolean": method = "booleanValue"; break;
                case "java.lang.Character": method = "charValue"; break;
                case "java.lang.Short": method = "shortValue"; break;
                case "java.lang.Byte": method = "byteValue"; break;
                default: return v;
            }
            List<Method> methods = obj.referenceType().methodsByName(method);
            if (methods.isEmpty()) return v;
            try {
                return obj.invokeMethod(thread, methods.get(0),
                    Collections.emptyList(), ObjectReference.INVOKE_SINGLE_THREADED);
            } catch (Exception e) {
                return v;
            }
        }

        // ---- Type helpers ----

        private boolean isNumeric(Value v) {
            return v instanceof IntegerValue || v instanceof LongValue
                || v instanceof FloatValue || v instanceof DoubleValue
                || v instanceof ShortValue || v instanceof ByteValue;
        }

        private boolean isFloatingPoint(Value v) {
            return v instanceof FloatValue || v instanceof DoubleValue;
        }

        private boolean isStringLike(Value v) {
            return v instanceof StringReference;
        }

        private boolean toBoolean(Value v) {
            if (v == null) return false;
            v = unbox(v);
            if (v instanceof BooleanValue) return ((BooleanValue) v).value();
            if (v instanceof IntegerValue) return ((IntegerValue) v).value() != 0;
            if (v instanceof LongValue) return ((LongValue) v).value() != 0;
            return true; // objects are truthy
        }

        private long toLong(Value v) {
            if (v instanceof IntegerValue) return ((IntegerValue) v).value();
            if (v instanceof LongValue) return ((LongValue) v).value();
            if (v instanceof ShortValue) return ((ShortValue) v).value();
            if (v instanceof ByteValue) return ((ByteValue) v).value();
            if (v instanceof CharValue) return ((CharValue) v).value();
            throw error("Cannot convert to long: " + (v != null ? v.type().name() : "null"));
        }

        private double toDouble(Value v) {
            if (v instanceof DoubleValue) return ((DoubleValue) v).value();
            if (v instanceof FloatValue) return ((FloatValue) v).value();
            return (double) toLong(v);
        }

        private String valueToString(Value v) {
            if (v == null) return "null";
            if (v instanceof StringReference) return ((StringReference) v).value();
            if (v instanceof PrimitiveValue) return v.toString();
            if (v instanceof ObjectReference) {
                ObjectReference obj = (ObjectReference) v;
                try {
                    List<Method> methods = obj.referenceType().methodsByName("toString");
                    for (Method m : methods) {
                        if (m.argumentTypeNames().isEmpty()) {
                            Value result = obj.invokeMethod(thread, m,
                                Collections.emptyList(), ObjectReference.INVOKE_SINGLE_THREADED);
                            if (result instanceof StringReference) {
                                return ((StringReference) result).value();
                            }
                        }
                    }
                } catch (Exception e) { /* fallback */ }
                return obj.referenceType().name() + "@" + obj.uniqueID();
            }
            return String.valueOf(v);
        }

        private boolean isPrimitiveTypeName(String name) {
            switch (name) {
                case "int": case "long": case "float": case "double":
                case "boolean": case "char": case "short": case "byte":
                    return true;
                default: return false;
            }
        }

        private boolean isWidenable(String from, String to) {
            // Java primitive widening conversions
            switch (from) {
                case "byte": return "short".equals(to) || "int".equals(to) || "long".equals(to) || "float".equals(to) || "double".equals(to);
                case "short": return "int".equals(to) || "long".equals(to) || "float".equals(to) || "double".equals(to);
                case "char": return "int".equals(to) || "long".equals(to) || "float".equals(to) || "double".equals(to);
                case "int": return "long".equals(to) || "float".equals(to) || "double".equals(to);
                case "long": return "float".equals(to) || "double".equals(to);
                case "float": return "double".equals(to);
                default: return false;
            }
        }

        private String boxedName(String primitive) {
            switch (primitive) {
                case "int": return "java.lang.Integer";
                case "long": return "java.lang.Long";
                case "float": return "java.lang.Float";
                case "double": return "java.lang.Double";
                case "boolean": return "java.lang.Boolean";
                case "char": return "java.lang.Character";
                case "short": return "java.lang.Short";
                case "byte": return "java.lang.Byte";
                default: return null;
            }
        }

        private String unboxedName(String boxed) {
            switch (boxed) {
                case "java.lang.Integer": return "int";
                case "java.lang.Long": return "long";
                case "java.lang.Float": return "float";
                case "java.lang.Double": return "double";
                case "java.lang.Boolean": return "boolean";
                case "java.lang.Character": return "char";
                case "java.lang.Short": return "short";
                case "java.lang.Byte": return "byte";
                default: return null;
            }
        }
    }

    // Minimal recursive-descent JSON parser
    private static class JsonParser {
        private final String input;
        private int pos;

        JsonParser(String input) {
            this.input = input;
            this.pos = 0;
        }

        Object parseValue() {
            skipWhitespace();
            if (pos >= input.length()) return null;
            char c = input.charAt(pos);
            if (c == '{') return parseObject();
            if (c == '[') return parseArray();
            if (c == '"') return parseString();
            if (c == 't' || c == 'f') return parseBoolean();
            if (c == 'n') return parseNull();
            return parseNumber();
        }

        Map<String, Object> parseObject() {
            Map<String, Object> map = new LinkedHashMap<>();
            pos++; // skip '{'
            skipWhitespace();
            if (pos < input.length() && input.charAt(pos) == '}') { pos++; return map; }
            while (pos < input.length()) {
                skipWhitespace();
                String key = parseString();
                skipWhitespace();
                pos++; // skip ':'
                Object value = parseValue();
                map.put(key, value);
                skipWhitespace();
                if (pos < input.length() && input.charAt(pos) == ',') { pos++; continue; }
                break;
            }
            if (pos < input.length() && input.charAt(pos) == '}') pos++;
            return map;
        }

        List<Object> parseArray() {
            List<Object> list = new ArrayList<>();
            pos++; // skip '['
            skipWhitespace();
            if (pos < input.length() && input.charAt(pos) == ']') { pos++; return list; }
            while (pos < input.length()) {
                list.add(parseValue());
                skipWhitespace();
                if (pos < input.length() && input.charAt(pos) == ',') { pos++; continue; }
                break;
            }
            if (pos < input.length() && input.charAt(pos) == ']') pos++;
            return list;
        }

        String parseString() {
            pos++; // skip opening '"'
            StringBuilder sb = new StringBuilder();
            while (pos < input.length()) {
                char c = input.charAt(pos);
                if (c == '"') { pos++; return sb.toString(); }
                if (c == '\\') {
                    pos++;
                    if (pos >= input.length()) break;
                    char esc = input.charAt(pos);
                    switch (esc) {
                        case '"': sb.append('"'); break;
                        case '\\': sb.append('\\'); break;
                        case '/': sb.append('/'); break;
                        case 'n': sb.append('\n'); break;
                        case 'r': sb.append('\r'); break;
                        case 't': sb.append('\t'); break;
                        case 'b': sb.append('\b'); break;
                        case 'f': sb.append('\f'); break;
                        case 'u':
                            if (pos + 5 > input.length()) throw new RuntimeException("Unterminated \\u escape in JSON string");
                            String hex = input.substring(pos + 1, pos + 5);
                            sb.append((char) Integer.parseInt(hex, 16));
                            pos += 4;
                            break;
                        default: sb.append(esc);
                    }
                } else {
                    sb.append(c);
                }
                pos++;
            }
            return sb.toString();
        }

        Object parseNumber() {
            int start = pos;
            if (pos < input.length() && input.charAt(pos) == '-') pos++;
            while (pos < input.length() && Character.isDigit(input.charAt(pos))) pos++;
            boolean isFloat = false;
            if (pos < input.length() && input.charAt(pos) == '.') {
                isFloat = true;
                pos++;
                while (pos < input.length() && Character.isDigit(input.charAt(pos))) pos++;
            }
            if (pos < input.length() && (input.charAt(pos) == 'e' || input.charAt(pos) == 'E')) {
                isFloat = true;
                pos++;
                if (pos < input.length() && (input.charAt(pos) == '+' || input.charAt(pos) == '-')) pos++;
                while (pos < input.length() && Character.isDigit(input.charAt(pos))) pos++;
            }
            String numStr = input.substring(start, pos);
            if (isFloat) return Double.parseDouble(numStr);
            long l = Long.parseLong(numStr);
            if (l >= Integer.MIN_VALUE && l <= Integer.MAX_VALUE) return (int) l;
            return l;
        }

        Boolean parseBoolean() {
            if (input.startsWith("true", pos)) { pos += 4; return true; }
            if (input.startsWith("false", pos)) { pos += 5; return false; }
            throw new RuntimeException("Invalid boolean at " + pos);
        }

        Object parseNull() {
            if (input.startsWith("null", pos)) { pos += 4; return null; }
            throw new RuntimeException("Invalid null at " + pos);
        }

        void skipWhitespace() {
            while (pos < input.length() && Character.isWhitespace(input.charAt(pos))) pos++;
        }
    }

    // ========== Map/JSON Helpers ==========

    private static String str(Map<String, Object> m, String key) {
        if (m == null) return null;
        Object v = m.get(key);
        return v != null ? String.valueOf(v) : null;
    }

    private static String strOr(Map<String, Object> m, String key, String def) {
        String v = str(m, key);
        return v != null ? v : def;
    }

    private static int intVal(Map<String, Object> m, String key) {
        if (m == null) return 0;
        Object v = m.get(key);
        if (v instanceof Number) return ((Number) v).intValue();
        if (v instanceof String) try { return Integer.parseInt((String) v); } catch (NumberFormatException e) { /* */ }
        return 0;
    }

    private static long longVal(Map<String, Object> m, String key) {
        if (m == null) return 0L;
        Object v = m.get(key);
        if (v instanceof Number) return ((Number) v).longValue();
        if (v instanceof String) try { return Long.parseLong((String) v); } catch (NumberFormatException e) { /* */ }
        return 0L;
    }

    private static Integer intValOrNull(Map<String, Object> m, String key) {
        if (m == null) return null;
        Object v = m.get(key);
        if (v instanceof Number) return ((Number) v).intValue();
        if (v instanceof String) try { return Integer.parseInt((String) v); } catch (NumberFormatException e) { /* */ }
        return null;
    }

    private static boolean boolVal(Map<String, Object> m, String key, boolean def) {
        if (m == null) return def;
        Object v = m.get(key);
        if (v instanceof Boolean) return (Boolean) v;
        if (v instanceof String) return Boolean.parseBoolean((String) v);
        return def;
    }

    @SuppressWarnings("unchecked")
    private static Map<String, Object> map(Map<String, Object> m, String key) {
        if (m == null) return null;
        Object v = m.get(key);
        return v instanceof Map ? (Map<String, Object>) v : null;
    }

    @SuppressWarnings("unchecked")
    private static List<Object> list(Map<String, Object> m, String key) {
        if (m == null) return null;
        Object v = m.get(key);
        return v instanceof List ? (List<Object>) v : null;
    }

    @SuppressWarnings("unchecked")
    private static Map<String, Object> asMap(Object obj) {
        return obj instanceof Map ? (Map<String, Object>) obj : new HashMap<>();
    }

    private static Map<String, Object> mapOf(String key, Object value) {
        Map<String, Object> m = new HashMap<>();
        m.put(key, value);
        return m;
    }

    private static void log(String msg) {
        System.err.println("[JdiDapServer] " + msg);
    }

    private static void logVerbose(String msg) {
        if (debug) System.err.println("[JdiDapServer] " + msg);
    }
}
