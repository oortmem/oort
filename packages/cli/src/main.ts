#!/usr/bin/env node
/**
 * The `oort` bin. A hook run (`oort hook <event>`) must exit 0 whatever
 * happens, so crash handlers are installed before anything else loads; the
 * hook command itself exits the moment its stdout is flushed.
 */
const evalMode = process.execArgv.some((a) => ['-e', '--eval', '-p', '--print'].includes(a));
const args = process.argv.slice(evalMode ? 1 : 2);
const hook = args[0] === 'hook';
if (hook) {
  const bail = (): never => process.exit(0);
  process.on('uncaughtException', bail);
  process.on('unhandledRejection', bail);
}

/**
 * `oort hook <event>` skips the argument parser and every other command module: a hook runs on
 * every prompt and every turn, and only needs the hook command and the wiring (CON-51). Flags
 * (`--help`) still go through the full CLI.
 */
const fastHook = hook && args.length >= 2 && args.slice(1).every((a) => !a.startsWith('-'));

try {
  if (fastHook) {
    const startedAt = performance.now();
    const event = args[1] as string;
    const { processIo, binPath, HOOK_STDIN_CAP_MS } = await import('./io.js');
    let via = 'process';
    /** Starts `oort serve`, once this hook's answer is written (set below when one should). */
    let startDaemon: (() => void) | undefined;
    const io = processIo(evalMode ? undefined : process.argv[1], {
      hook,
      ...(process.env['OORT_HOOK_TIMING'] === '1' && { timing: () => `${event} via=${via}` }),
      afterOutput: () => startDaemon?.(),
    });
    /**
     * The two events that inject context try `oort serve` first (CON-18): one connect to a local
     * socket (50 ms at most) and one answer. Anything else (no daemon, a slow or broken one,
     * another version) runs the hook in-process below, exactly as without a daemon.
     */
    let stdin: string | undefined;
    let served = false;
    if (event === 'UserPromptSubmit' || event === 'SessionStart') {
      stdin = await io.readStdin(HOOK_STDIN_CAP_MS);
      try {
        const client = await import('./serve-client.js');
        const timing = io.env['OORT_HOOK_TIMING'] === '1';
        const asked = performance.now();
        const r = await client.hookViaDaemon(event, stdin, io.cwd, io.env, { timing });
        if (r.served) {
          served = true;
          via = 'daemon';
          if (timing && r.timings !== undefined) {
            // The daemon's own timings, and the whole socket exchange as this process saw it.
            const { timingLine } = await import('./timing-line.js');
            io.err(timingLine('daemon', { ...r.timings, socketMs: performance.now() - asked }));
          }
          let stdout = r.stdout;
          if (event === 'SessionStart' || r.failed === true) {
            // One line for the person (`systemMessage`), never the model: memory keeps failing,
            // or a new release.
            const [
              { sessionStartNotice },
              { failureNotice },
              { homeFrom, cliVersion },
              { homedir },
            ] = await Promise.all([
              import('./update-check.js'),
              import('./hook-notice.js'),
              import('./serve-protocol.js'),
              import('node:os'),
            ]);
            const home = homeFrom(io.env, homedir);
            const current = cliVersion();
            stdout = await failureNotice(stdout, { event, stdin, home, current });
            if (event === 'SessionStart') {
              stdout = sessionStartNotice(stdout, stdin, {
                home,
                env: io.env,
                current,
                spawnRefresh: () => io.spawnUpdateCheck?.(),
              });
            }
          }
          io.hookExit(stdout);
        } else {
          // No daemon answered. `serve.autostart` (on by default) or a `restarting` daemon: start
          // one for the prompts that follow, but only after this hook has answered in-process
          // (`afterOutput`), so this prompt never waits on it. Best effort: a start that fails
          // opens the breaker (1, 5, then 30 minutes) and never changes this hook's answer.
          const [{ homeFrom }, { homedir }, { realpathSync }] = await Promise.all([
            import('./serve-protocol.js'),
            import('node:os'),
            import('node:fs'),
          ]);
          const home = homeFrom(io.env, homedir);
          if (client.autostartPlan(r, home, io.env) !== undefined) {
            startDaemon = () => {
              try {
                client.spawnDaemon(realpathSync(binPath()), home, io.env);
              } catch {
                client.recordStartFailure(home, 'start');
              }
            };
          }
        }
      } catch {
        // Whatever went wrong talking to the daemon, the hook runs in-process below.
      }
    }
    if (!served) {
      const [{ hookCommand }, { wire }, { keychainFor }] = await Promise.all([
        import('./commands/hook.js'),
        import('./wire.js'),
        import('./keychain.js'),
      ]);
      const keychain = keychainFor(io.env, {
        warn: (m) => io.err(`oort: ${m}\n`),
        promptSecret: (q) => io.askSecret(q),
      });
      await hookCommand(
        event,
        { io, wire, keychain },
        {
          ...(stdin !== undefined && { stdin }),
          startedAt,
        },
      );
    }
    process.exitCode = 0;
  } else {
    const { runCli } = await import('./program.js');
    const { processIo } = await import('./io.js');
    const code = await runCli(args, processIo(evalMode ? undefined : process.argv[1], { hook }));
    process.exitCode = hook ? 0 : code;
  }
} catch (e) {
  if (hook) process.exit(0);
  process.stderr.write(`oort: ${e instanceof Error ? e.message : String(e)}\n`);
  process.exitCode = 1;
}
