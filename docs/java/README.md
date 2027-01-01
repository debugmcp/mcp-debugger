# Java Debugging with Debug MCP Server

The Debug MCP Server provides Java debugging through a JDI bridge (`JdiDapServer.java`) — a single Java file that implements DAP over TCP using JDI (`com.sun.jdi.*`) directly. JDI ships with every JDK, so there are zero external dependencies.

## Architecture

```
MCP Client → MCP Server → ProxyManager → TCP → JdiDapServer (JVM)
                                                    ↓
                                              JDI (com.sun.jdi.*)
                                                    ↓
                                              Target JVM (via JDWP)
```

JdiDapServer is a single-file Java program that:
- Accepts DAP requests over TCP (Content-Length framed JSON)
- Uses JDI to launch or attach to a target JVM
- Handles deferred breakpoints via `ClassPrepareRequest` for classes not yet loaded
- Maps JDI events (breakpoints, steps, thread events) to DAP events
- Compiles with `javac --release 21` (no external dependencies)

## Prerequisites

1. **JDK 21+ recommended** (installed from [adoptium.net](https://adoptium.net/) or your OS package manager). The adapter factory emits a warning for JDK versions below 21 but does not block execution; lower versions may work in practice.
2. **`java` on your PATH** (or `JAVA_HOME` set) for running the JDI bridge; **`javac`** is additionally needed to compile the bridge on first use and to compile your target Java sources with debug info

Verify your installation:
```bash
java -version    # Should show JDK 21+
javac -version   # Should show matching version
```

### Compilation Requirements

**You must compile target code with `javac -g`** (full debug info). Without `-g`, javac omits the `LocalVariableTable` from `.class` files, and the debugger will return empty variable lists even when stopped at a breakpoint.

```bash
# Correct: includes LocalVariableTable for variable inspection
javac -g MyProgram.java

# Wrong: variables will be empty in the debugger
javac MyProgram.java
```

If you use a build tool:
- **Gradle**: Debug info is included by default (`-g` is the default for `compileJava`)
- **Maven**: Debug info is included by default (`maven-compiler-plugin` uses `-g` by default)

## Debugging Modes

### Launch Mode

JDI bridge spawns the JVM and connects via JDI. The adapter derives `mainClass` from the `program` field in the launch configuration and forwards `classpath`, `vmArgs`, `javaPath`, and the program `args`.

The launched JVM's JDWP debug port listens only on `127.0.0.1`; the bridge connects to that same literal address. Both run on the same machine or inside the same container, so the launch port does not need to be published.

Put the Java-specific keys in `start_debugging`'s `adapterLaunchConfig` — the parameter reserved for adapter-specific overrides — and leave standard DAP keys such as `stopOnEntry` in `dapLaunchArgs`. Both objects are merged into the one launch config the adapter transforms, so either container reaches the bridge; `adapterLaunchConfig` is the documented home (see [tool reference](../tool-reference.md#start_debugging)).

```text
start_debugging { "sessionId": "your-session-id",
                  "scriptPath": "/path/to/MyProgram.java",
                  "args": ["--verbose"],
                  "adapterLaunchConfig": { "classpath": "/path/to/classes" },
                  "dapLaunchArgs": { "stopOnEntry": true } }
```

Key launch arguments:
- `mainClass` is **derived, not passed**: the adapter reads the launch config's `program` (which defaults to `scriptPath`) and turns a `.java` path into its base name — `/path/to/MyProgram.java` yields `MyProgram`. Any other `program` value is used verbatim, so `"adapterLaunchConfig": {"program": "com.example.Main"}` names a fully-qualified class that does not match the file name. A `mainClass` key you pass yourself is overwritten by this derivation.
- `classpath`: Directory or classpath containing compiled `.class` files (default: `'.'`; typically needed — the JVM will not find your classes without it). Absolute is safest. Since #642 the JVM runs in the launch config's `cwd` — the session layer defaults it to the script's directory when you pass none — so a relative classpath resolves against that, not against the server's install directory. `env` is applied to the JVM's environment too (a JSON `null` value removes a variable).
- `stopOnEntry`: Whether to pause at the first line of `main()`. **Through `start_debugging` the
  effective default is `false`** — the session layer merges `{ stopOnEntry: false, justMyCode: true }`
  underneath your `dapLaunchArgs` (`src/session/session-manager-core.ts:198`), so the Java adapter's
  own `?? true` fallback never fires on this path. Pass `"stopOnEntry": true` explicitly to pause at
  entry. (The adapter-level default of `true` is real but only observable when calling
  `transformLaunchConfig` directly, as the unit tests do.) Note that `JdiDapServer` does not yet
  read `justMyCode` when creating JDI `StepRequest`s (issue #1189), so `step_into` on a line that
  calls a JDK method first (`Math.max(...)`) enters that JDK frame; the step answer's top-level
  `note` discloses that execution paused inside an internal frame (issue #1181).
- `javaPath`: Path to the `java` executable (overrides auto-detection)
- `vmArgs`: Additional JVM arguments as one space-separated string (e.g., `"-Xmx512m"`)
- Program arguments come from `start_debugging`'s top-level `args` array and are appended after the main class

### Attach Mode

Connect to a running JVM that was started with JDWP agent.

Start your JVM with JDWP enabled:
```bash
java -agentlib:jdwp=transport=dt_socket,server=y,address=127.0.0.1:5005,suspend=y \
     -cp . MyProgram
```

- `suspend=y` pauses the JVM until a debugger attaches (recommended for debugging from the start)
- `suspend=n` lets the JVM run immediately (useful for attaching to running servers)

Java attach is **port-only**: JDWP has no PID step, so an `attach_to_process { processId }` is refused by name before the bridge starts, with this recipe (`'java' does not attach by processId — JDWP has no PID step; start the JVM with -agentlib:jdwp=… and pass that port`), and the session stays usable. A request naming neither `port` nor `processId` is refused the same way (issue #895).

```text
attach_to_process { "sessionId": "your-session-id", "host": "127.0.0.1", "port": 5005 }
```

Key attach arguments:
- `port` (required): JDWP debug port
- `host`: Target hostname (default: `127.0.0.1`), also accepted as `adapterConfig.hostName` when it agrees with any supplied `host`
- `stopOnEntry`: asks the bridge to suspend the VM on attach. The bridge's own default for this
  argument is `false` (`handleAttach` in `JdiDapServer.java`), but you will normally see the session paused
  anyway: `JavaAdapterPolicy` declares `getAttachBehavior: () => ({ pauseAfterAttach: true,
  pauseAllThreads: true })`, so mcp-debugger issues a pause of its own once the attach is verified.
- `sourcePaths`: the directories your sources start under (the parent of `com/` for a class in
  `com.acme`). An attach spawns nothing and knows no program, so this is how it learns where a
  stop's source file is — see [Where a stop's source file is found](#where-a-stops-source-file-is-found).

Those four are the only keys the JDI bridge's **attach handler** reads (`sourcePaths` reaches it
as `sourceRoots` and `defaultPackageRoots`). That is a statement about the bridge, not about `attach_to_process` as a
whole — `verifyTimeout`, `breakOnExceptions` and `adapterConfig` are consumed by mcp-debugger's
own attach controller before the bridge is involved, and never reach it. Breakpoints need no
source-path list: they resolve classes from the `file` you give `set_breakpoint`, which may be a
path or a fully-qualified class name.

## Debugging Workflow

### 1. Create a Debug Session

```text
create_debug_session { "language": "java", "name": "My Java Debug Session" }
```

### 2. Set Breakpoints

Set breakpoints before starting/attaching. Breakpoints must be on executable lines (assignments, method calls, conditionals) — not on blank lines, comments, or declarations. Conditional breakpoints (with a `condition` expression) and exception breakpoints are also supported by the JDI bridge. On an exception stop the bridge answers the DAP `exceptionInfo` request, so `lastStop.exceptionInfo` (exception class, break mode, message, stack trace) is populated shortly after the pause.

```text
set_breakpoint { "sessionId": "your-session-id", "file": "/path/to/MyProgram.java", "line": 15 }
```

### 3. Start or Attach

Use `start_debugging` for launch mode or `attach_to_process` for attach mode (see above).

### 4. Control Execution

While the program is running, call `pause_execution` without a `threadId` to suspend the whole JVM. The bridge picks a thread with stack frames to show where execution stopped. Pass a specific `threadId` to suspend only that thread.

When paused at a breakpoint:

```text
# Step over (execute current line)
step_over { "sessionId": "..." }

# Step into (enter function calls)
step_into { "sessionId": "..." }

# Step out (return from current function)
step_out { "sessionId": "..." }

# Continue (run until next breakpoint)
continue_execution { "sessionId": "..." }
```

**A `suspendPolicy: "thread"` breakpoint holds one thread, for one reported stop (issue #1549).** The first thread to reach it stops and is reported; the rest of the program runs. While that stop is held, another thread that reaches the same breakpoint is not stopped: it runs on, its `condition` is not evaluated, and the bridge counts it. The first such arrival is announced in the session output (`get_output`), and when the stop is continued or stepped the output says how many arrivals were observed and let run (a detach and the end of the program say it too, while the output can still be delivered). One hit of a different thread-policy breakpoint during the hold, or during a stop of every thread, is kept, its thread suspended, and reported as the next stop right after the current one is continued; a further hit is let run and counted in the same line. `continue_execution` resumes the program whichever thread it names (the bridge has no single-thread execution): it releases every suspension the debugger made, a held stop, a `pause_execution` of one thread or of every thread, a stop of every thread, except the kept stop, which is reported next. So after a continue no thread is left suspended for a stop the session no longer shows; a step and a detach end the hold the same way. A step lets the kept hit run too, and the output says so. Before, every thread that reached the line stopped and was reported, and `continue_execution` resumed only one of them: in a thread pool, the rest stayed parked until the session detached.

### 5. Examine Program State

```text
# Get local variables in current frame
get_local_variables { "sessionId": "..." }

# Get call stack
get_stack_trace { "sessionId": "..." }

# Evaluate an expression (frameId is optional; defaults to top frame; pass an id from get_stack_trace)
# The evaluator supports field access, method calls, arithmetic, and string concatenation
evaluate_expression { "sessionId": "...", "expression": "x + y" }
```

**Method calls in a condition or an expression (issue #1546).** An expression or a breakpoint `condition` that only reads (locals, fields, array elements, arithmetic, comparisons, boxed numbers) is evaluated with no method call. One that calls a method (`tenant.equals("acme")`, `list.size()`, joining an object to a string) runs on the bridge's one call thread: a condition waits for it at most 3 s from the hit, and `evaluate_expression` is answered when the call returns or at 10 s from the request, whichever comes first. While a call is out, `pause_execution`, `continue_execution` and a detach answer at once. The JVM makes a call only on a thread its own event stopped, suspended once, and the bridge decides that before it calls: a thread that only a pause or another thread's stop of every thread holds, or that a pause or a second stop also holds, is declined at once, as is a call while an earlier one is out or while another thread is still at the stop an earlier call left (until a continue releases it), and the answer says which. While a thread's call is out, that thread stays at its stop: an evaluate, a step or a read of its stack or variables on it is declined and says why; `continue_execution` releases every other thread and says that the calling thread is reported at its stop when the call returns, which it is, as a stop of its own; a breakpoint the call itself reaches is let run and said in the session output, never reported. The JVM cannot cancel a call, so one that never returns keeps that thread in the call and later calls are declined. A condition that cannot be evaluated counts as true: the hit stops like any other (held, kept or counted under the thread-policy rules above; one whose call is still out is always reported), and the stop's description says why; when its call outlived its bound, the description also says the thread is inside the call and its stack can be read once the call returns, when the stop is reported again. If the program ends while a call is out, an evaluate still waiting answers that the session ended, and nothing more is said about the call (issue #1591). Before, a call that met another breakpoint hit (a pool hitting a method-calling condition, or an evaluation during which another thread stopped) could leave every thread suspended while the session said "running".

**Frame ids and variable references belong to one stop.** A `frameId` from `get_stack_trace` and a `variablesReference` from `get_scopes` or `get_variables` name a frame of a thread while that thread stays where it stopped. Every read takes the frame from the thread again, so a method call in an expression does not spoil the locals read after it: `tenant.length() + score` evaluates, and the `Locals` scope reads the same before and after an evaluation (issue #1547). Once the thread runs again (`continue_execution`, a step, the start of a launch, or a class load or false condition the bridge resumes past), its ids are retired and never handed out again: a `get_scopes`, `get_variables` or `evaluate_expression` given one answers an error that says it belongs to an earlier stop, never an empty list (issue #1295). Read the stack and scopes again. A stack is read only from the thread it names: `get_stack_trace` for a thread that is running (a `suspendPolicy: "thread"` stop, or a pause of one thread, leaves the others running) answers that it is running and can be read while it is stopped, a thread that ended answers that it ended, an id that is no thread of the program answers that it has ended or is unknown, and once the program is gone the answer says the session ended; it never answers with another thread's frames (issue #1587). A `continue_execution` that resumes only one thread (a `suspendPolicy: "thread"` stop) retires that thread's ids only. An id the bridge never issued answers that it is unknown, and a reference to an object that was garbage-collected says so. `hot_reload` is not a resume: the stop's ids stay valid, except that a frame whose method was redefined while it was stopped runs the old code, whose locals JDI cannot read; its ids say that, and a step or continue past it is the way on.

### 6. Close the Session

```text
close_debug_session { "sessionId": "..." }
```

## Which classes a line breakpoint binds to

A line breakpoint set by path names a file, and a file names the set of classes compiled from it: the top-level class, its nested, inner, local and anonymous classes (lambdas are methods of these), and any secondary top-level class the file declares (`class Helper` beside `public class Main` in `Main.java`). The bridge identifies them the way Java does (issues #1548, #1158):

**A line with code in more than one method stops in each of them (issue #1563).** A line breakpoint is set at the first location of its line in every method that has code there, so on a one-line lambda such as `list.forEach(x -> f(x));` it stops once in the enclosing method and then once per call of the lambda, in the lambda's own frame (its parameter, the locals it captures and, in an instance method, `this`); an anonymous class written on one line stops in the enclosing method, in the class's constructor and in its method. It is one breakpoint throughout: one id, its condition evaluated in the frame of each hit (where a name it uses does not exist, as a lambda's parameter in the enclosing method, the stop says the condition was not evaluated and why). Within one method it is one location, the line's first: a loop header whose condition and update share a line (`j < 3; j++) {` under `for (int j = 0;`) stops once per pass, not twice, and a header written on one line (`for (int j = 0; j < 3; j++) {`, `for (int x : list) {`) stops once in all, where the loop starts, as before. The bridge methods javac adds for a generic override are left out where the line has other code in the same class (two classes written on one line are decided separately, so a bridge in the second can still stop), so a one-line class implementing `Box<String>` stops in its constructor and its own `put(String v)`, not also in the erased `put(Object)`; a line whose only code is bridges (a generic class's declaration line) still binds, in them.

- **The file's key** is the package the file declares plus its file name: `demo/Svc.java` for a `Svc.java` that starts with `package demo;`, wherever the file sits. A workspace copy outside any package-shaped directory binds like the original. The bridge reads the file's head for the declaration: an optional UTF-8 byte order mark, white space and `//` and `/* */` comments, then `package a.b;` (or `package a.b` with no `;`, as Kotlin, Scala and Groovy write it). A file that starts with a Java declaration instead (`import`, an annotation, `class`) is in the default package: an annotation may come before `package` only in `package-info.java`, which has no code to break in. A file that starts with something the reader does not follow (a Kotlin `@file:` annotation, a `#!` line, a unicode escape) is treated as a file the bridge could not read. The file is the one its real path names, so a link or a directory junction to it is the same file, two spellings of one path share one set of requests, and a file name typed in another case on a file system that ignores case is the file's own name.
- **A class's key** is its package plus its `SourceFile` attribute (what JDI's `sourcePaths("Java")` holds). Every class of the file carries the file's name there; a class whose own name merely contains a `$` (`Pair$Left` in `Pair$Left.java`) carries its own, so it is never taken for a nested class of `Pair.java`.
- A breakpoint is set on **every** loaded class whose key is the file's, one request per method with code at the line in each class, whatever order the classes load in. A class of the file that loads later is bound when it loads, and the client gets a `breakpoint` event with the id the `setBreakpoints` answer gave.

When the file cannot be read (a path from another machine) or its head is not one the reader follows (a `\u` escape, an unclosed comment), its package is unknown. Then a class binds only when the request path ends with the class's key on whole path segments: `/x/abc/Seg.java` is the file of `abc.Seg`, never of `zabc.Seg` or `bc.Seg`, and a path with directories never names a default-package class (`/remote/Helper.java` is not the file of `Helper`). Backslashes count as separators and a drive letter is just the path's start; case is compared as written. The answer says the file could not be read. Such a path never unsets another file's breakpoints: only a file the bridge read has a known key. When a file the bridge read names the same classes, that file is set and the unread path is not, and its answer says so.

A class compiled without a `SourceFile` attribute (`javac -g:lines` or `-g:none`) has no source identity but its name: the class the file is named after, or one whose name starts with that name and a `$` and that carries line numbers. `-g:lines` classes bind that way; a secondary top-level class of such a build does not. Because only the name is left, a `-g:lines` class such as `Pair$Left` in a file of its own is taken for a class of `Pair.java`, and the answer says the class was matched by name only. A class with no line numbers at all (`-g:none`) is answered `verified: false` with a message that names it and says to recompile with `-g`.

**Two files with the same key.** Two files the bridge read that name the same package-relative path (`src/a/Foo.java` and `src/b/Foo.java`, both in the default package; or two modules with the same package and class) are indistinguishable to JDI: it does not record which directory a class was compiled from. While both have breakpoints, neither is set, and each answer is `verified: false` with a message that names the other file. Remove the breakpoints of one and the other binds. A single file whose key is carried by classes in several class loaders (the same class loaded twice) binds in each, and the answer says how many loaders.

`verified: true` means at least one `BreakpointRequest` is planted at an executable location. Otherwise the answer says why: the class is not loaded yet (pending), the loaded classes of the file have no code at that line (pending until another class of the file loads), they have no line numbers, or the source is ambiguous.

Classes that are not loaded yet are watched with `ClassPrepareRequest`s filtered by source name (and, for classes without a `SourceFile`, by class name). The watches are shared by the files that need them and released with the last breakpoint that needs them; a class found twice (by two watches, or by a watch and a scan) gets a breakpoint's requests once. After `hot_reload` redefines a class, its breakpoints are planted again on the same class by the same rule. No manual re-sends are needed, in launch or attach mode.

A breakpoint set by class name (`file: "demo.Svc"`) names the file that class was compiled from: once the class is loaded, every class of that file binds. Before it loads, a class named inside it (`demo.Svc$Nested`) binds when its source file is `demo/Svc.java`. The name is the fully qualified binary name: `file: "Svc"` names a default-package class `Svc`, and while none is loaded the answer names the packaged classes of that simple name that are.

## Function Breakpoints

`set_breakpoint {function: "name"}` breaks on entry to a method by name — no file or line (issue #292). The bridge plants a `BreakpointRequest` at each concrete overload's entry location (the same technique jdb's `stop in` uses — full speed, no `MethodEntryRequest` overhead).

- **Name forms**: bare `helper`, class-qualified `Foo.helper` / `com.example.Foo.helper` / `Outer.Inner.helper`, constructors `Foo.<init>`. The rightmost dot always splits class from method (method names cannot contain dots).
- **Overloads**: every concrete overload binds; abstract and native methods are skipped (no bytecode). The response reports the first bound location as `boundLine`. An inherited method binds at the superclass's bytecode, so it also fires for sibling subclasses.
- **Deferral**: at launch no user classes are loaded yet, so binding normally happens on `ClassPrepareEvent` — the breakpoint reports pending in the response, then flips to verified via a breakpoint `changed` event. Qualified names register narrow class-prepare filters; bare names share one unfiltered watch that excludes JDK internals (`java.*`, `javax.*`, `sun.*`, `jdk.*`, `com.sun.*`), which also means a bare name cannot target a JDK method — qualify the class if you need that. While any bare-name function breakpoint exists, each non-JDK class load costs one suspend/resume round-trip (same class of overhead as deferred line breakpoints).
- **Conditions**: `condition` works exactly like line-breakpoint conditions (evaluated on hit; evaluation errors default to breaking).
- Stops report `reason: "function breakpoint"`.

## Where a stop's source file is found

The JVM knows a frame's source by a path relative to its source root: `com/acme/App.java` for a class in `com.acme`, a bare `PauseTest.java` in the default package. The bridge turns that into a path you can pass to `get_source_context` or `set_breakpoint` by looking the relative path up under the source roots the session knows, and the stop answer then carries `context` and the [stale-build](#stale-builds) check like any other (issue #1138). Before, only a class that had a line breakpoint set by path reported one; a pause, a function-breakpoint stop, an exception or a step into another class answered the relative name and no `context`.

The roots, in the order they are tried — the first one the file exists under wins:

1. The root a line breakpoint's path shows. A breakpoint on `/proj/src/com/acme/App.java` that lands on `com.acme.App` says the tree starts at `/proj/src`, so `com.acme.Helper` is found beside it. This works for attach sessions too, and is all an attach knows unless you pass `sourcePaths`.
2. `sourcePaths` (attach: the `attach_to_process` parameter; launch: `adapterLaunchConfig.sourcePaths`), then `adapterLaunchConfig.sourcePath` (a path list, split on the platform's separator). In a launch a relative entry is read against the launch's working directory, as a relative `classpath` entry is — and that is the script's own directory when the launch names no `cwd`, so a root written relative to the project (`src/main/java`) needs `cwd` set to the project, or an absolute path. An attach has no working directory to read it against, so give it absolute paths.
3. Launch only: the program's directory and up to eight directories above it, when `program` is a file.
4. Launch only: the working directory and up to eight directories above it. The working directory defaults to the script's directory, so a launch that names the class (`program: "com.acme.App"`) with `scriptPath` pointing at its source still finds the root.
5. Launch only: the `classpath` entries that are directories (not jars), for sources that sit beside their classes.

The directories *above* the program's and the working directory (3 and 4) are tried for a class in a package only: `com/acme/App.java` under an ancestor is specific enough to trust, and a bare `Util.java` is not. A default-package class is looked up where the session points — those two directories themselves, the classpath's directories, `sourcePaths`, a root a breakpoint showed — so an unrelated file of its name a few directories up is never answered as its source.

What is still answered by its relative name: a class whose source is under none of these (a library from a jar, the JDK's own classes, an attach with no breakpoint set and no `sourcePaths`). The lookup under a root is exact: the whole package path must exist there. The file a line breakpoint named is kept by the key breakpoints bind with (the package-relative path the file declares, see [Which classes a line breakpoint binds to](#which-classes-a-line-breakpoint-binds-to)), not by the file's base name: a class of the same simple name in another package, or in the default package, never borrows it (issue #1158). The answer comes from the breakpoints set now: a stop in a class answers the one file whose breakpoints hold that class. When two files contest it, or no file with breakpoints holds it (its breakpoints were removed, say), the roots decide, and a file under no root answers its relative name.

## Example: Launch Mode

```java
// Calculator.java
public class Calculator {
    static int add(int a, int b) {
        int result = a + b;   // Set breakpoint here (line 4)
        return result;
    }

    public static void main(String[] args) {
        int sum = add(10, 20);
        System.out.println("Sum: " + sum);
    }
}
```

```bash
# Compile with debug info
javac -g Calculator.java
```

1. Create debug session with `language: "java"`
2. Set breakpoint at line 4
3. Start debugging with `scriptPath: "/abs/path/Calculator.java"` and `adapterLaunchConfig: {"classpath": "/abs/path"}` (the directory holding `Calculator.class`)
4. When stopped at breakpoint, inspect variables: `a=10`, `b=20`

## Example: Attach Mode

```bash
# Terminal 1: Start JVM with JDWP
javac -g MyServer.java
java -agentlib:jdwp=transport=dt_socket,server=y,address=127.0.0.1:5005,suspend=y \
     -cp . MyServer
# Output: "Listening for transport dt_socket at address: 5005"
```

1. Create debug session with `language: "java"`
2. Set breakpoints on desired lines
3. Attach with `port: 5005`, `host: "127.0.0.1"`
4. Continue execution to resume the suspended JVM
5. Wait for breakpoint to fire, then inspect variables

## Stale builds

The adapter never compiles your code: JDI binds a breakpoint through the `.class` file's `LineNumberTable`, while `set_breakpoint` and the stop answers echo the line from the `.java` on disk. When the source is newer than the class file, the echo names a statement that is not the one that runs. Once a launch has named the classpath, mcp-debugger compares the two: a `set_breakpoint` whose `.java` is newer than its `.class` carries a `warning` naming both files and their mtimes, and `step_*`, `wait_for_stop` and `pause_execution` carry the same sentence as `note` (issue #950). The class file is looked for under each `classpath` directory (resolved against the launch `cwd`; `.` when none is given, as the bridge defaults it) at the package path that mirrors the source's directory chain, then beside the source (a bare `javac Foo.java`). Not covered: classes inside jars, attach sessions (no classpath is known), and stops in a class whose source is found under no source root (the bridge reports those by package-relative path — see [Where a stop's source file is found](#where-a-stops-source-file-is-found)). Before `start_debugging` nothing names the class file; after the launch, look for it on `set_breakpoint`, on the `start_debugging` answer itself when the program is already paused when the launch answers, on `wait_for_stop`, `step_*` and `pause_execution`, and on `get_stack_trace` when its top frame is in the file (#951). Recompile with `javac -g` to clear it.

## Troubleshooting

### Empty variables list
- Compile with `javac -g` to include `LocalVariableTable`
- Verify you're paused at an executable line, not a declaration or comment
- Check that the source file matches the compiled class (recompile after edits)

### Breakpoints not firing
- Ensure the breakpoint is on an executable line (not a comment, blank line, or import)
- Read the breakpoint's `message`: it says whether the class is not loaded yet, has no code or no line numbers at that line, or is claimed by another file with the same package-relative path
- Verify the package the file declares matches what the JVM loads
- In attach mode with `suspend=y`, you must `continue_execution` after attaching to let the program run to the breakpoint

### "Java not found" error
- Ensure JDK 21+ is installed: `java -version`
- Set `JAVA_HOME` or ensure `java` is on your PATH

### JDI bridge compilation failure
When a package build does not ship precompiled `JdiDapServer.class` files, the first Java launch or attach compiles `JdiDapServer.java` into the package's `java/out` directory. If that fails, the error message names the observed cause, the directory it tried to write, and bounded/redacted `javac` error headlines (and `mcp-debugger doctor java` reports whether the bridge is compiled, whether `javac` was found, and where a launch will try to compile it):
- **No `javac` / JRE only or `javac` older than 21**: install JDK 21+, set `JAVA_HOME` or put JDK 21+ ahead of older JDKs on `PATH`, and restart the MCP server for the changed environment to take effect
- **Output directory is not writable** (for example, a package installed by root and run by an unprivileged user) or **path is not a directory**: make the named `java/out` directory writable (or remove/rename a blocking file), compile `JdiDapServer.java` into a writable directory with `javac --release 21 -d <writable-dir> <path-to-JdiDapServer.java>` and set `JDI_BRIDGE_DIR=<writable-dir>`, or install a published release that ships precompiled bridge classes
- **Source missing from package**: reinstall `mcp-debugger` (or `@debugmcp/adapter-java`), or point `JDI_BRIDGE_DIR` at a directory containing a precompiled `JdiDapServer.class`
- **Other `javac` failure**: check the `javac` diagnostics in the error (if `com.sun.jdi` is reported missing, install a full JDK 21+ with the `jdk.jdi` module), or precompile into a writable directory and set `JDI_BRIDGE_DIR`

### Connection timeout (attach mode)
- Verify the JDWP port is correct and the JVM is listening
- Check for firewall rules blocking the port
- Ensure `server=y` is set in the JDWP agent string

## Hot Reload (hot_reload)

The `hot_reload` MCP tool (`redefine_classes` until #876; the old name is a deprecated alias that still answers, with a warning) hot-swaps changed Java classes into a running JVM using JDI's `VirtualMachine.redefineClasses()`. This enables edit-compile-reload workflows without restarting the debug session.

### Workflow

1. **Attach** to a running JVM (or launch a debug session)
2. **Edit** your Java source files
3. **Recompile** with `javac -g` to produce updated `.class` files
4. **Call `hot_reload`** with the classes directory:
   ```json
   {
     "sessionId": "your-session-id",
     "classesDir": "/project/build/classes/java/main",
     "sinceTimestamp": 0
   }
   ```
5. The tool scans for `.class` files, matches them against loaded classes, and redefines them
6. Use the returned `newestTimestamp` as `sinceTimestamp` on subsequent calls for incremental updates

### Limitations

- **No schema changes**: Adding or removing methods, fields, or interfaces will fail for that copy of the class (reported in the `failed` array). Other copies can still be redefined.
- **Class must be loaded**: Only classes already loaded by the JVM can be redefined. Unloaded classes are silently skipped (reported in `skippedNotLoaded`).
- **Every loaded copy**: A class loaded by more than one class loader (an application server's modules, a test runner's per-test loader) is redefined in each loader's copy, each on its own (issue #1562). `copies` lists every copy with its loader, whether it was redefined, and `replantError` when its breakpoints could not be planted again, and `copiesRedefined` counts the copies redefined. A copy the JVM refuses (it was loaded from another version of the class, with another schema) is named in `failed` with its loader, and the class is listed in `partiallyRedefined` with how many of its copies run the new code; it is in `redefined` only when every copy was. JDI cannot tell which class file a copy was loaded from, so every copy the new file can replace is redefined.
- **JVM support**: Requires a JVM that supports class redefinition (HotSpot does; some minimal JVMs may not).
- **Java only**: This tool is specific to Java debug sessions — it relies on JDI, which is a JVM-specific API.

### Example Output

```json
{
  "redefined": ["com.example.Foo", "com.example.Bar"],
  "redefinedCount": 2,
  "skippedNotLoaded": 5,
  "failedCount": 1,
  "copies": [
    {"fqcn": "com.example.Foo", "loader": "jdk.internal.loader.ClassLoaders$AppClassLoader@1", "redefined": true},
    {"fqcn": "com.example.Bar", "loader": "jdk.internal.loader.ClassLoaders$AppClassLoader@1", "redefined": true},
    {"fqcn": "com.example.Baz", "loader": "jdk.internal.loader.ClassLoaders$AppClassLoader@1", "redefined": false, "error": "UnsupportedOperationException: schema change"}
  ],
  "copiesRedefined": 2,
  "failed": [{"fqcn": "com.example.Baz", "loader": "jdk.internal.loader.ClassLoaders$AppClassLoader@1", "error": "UnsupportedOperationException: schema change"}],
  "scannedFiles": 8,
  "newestTimestamp": 1711500000000
}
```

## Additional Resources

- [Java Debug Interface (JDI)](https://docs.oracle.com/en/java/javase/17/docs/api/jdk.jdi/module-summary.html) — JVM debugging API
- [JDWP Reference](https://docs.oracle.com/en/java/javase/17/docs/specs/jdwp/jdwp-spec.html) — Wire protocol specification
- [DAP Protocol Specification](https://microsoft.github.io/debug-adapter-protocol/)
