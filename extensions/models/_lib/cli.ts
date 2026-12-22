/**
 * The one way github-release-watch runs a program: gh, signed in by the person
 * running it. Tests pass a fake {@link Gh} instead of {@link realGh}.
 *
 * @module
 */

/** What one gh call gave back. `code` is null when it never ran or was killed. */
export interface GhResult {
  /** The exit code, or null if gh could not start or hit its time limit. */
  code: number | null;
  /** Standard output. */
  stdout: string;
  /** Standard error. */
  stderr: string;
  /** True when the call was killed at its time limit. */
  timedOut: boolean;
}

/** Runs `gh` with these arguments, for at most `timeoutMs`. */
export type Gh = (args: string[], timeoutMs: number) => Promise<GhResult>;

/**
 * A {@link Gh} that runs the real gh from the PATH, with an argument array and
 * never a shell. No token is read or passed here: gh uses its own sign-in. At
 * the time limit it is killed.
 */
export const realGh: Gh = async (args, timeoutMs) => {
  let child: Deno.ChildProcess;
  try {
    // swamp-quality-ignore deno-command: reading GitHub with gh is this extension's purpose; arguments are an array, never a shell
    child = new Deno.Command("gh", {
      args,
      env: {
        GH_PROMPT_DISABLED: "1",
        GH_NO_UPDATE_NOTIFIER: "1",
        NO_COLOR: "1",
      },
      stdin: "null",
      stdout: "piped",
      stderr: "piped",
    }).spawn();
  } catch (error) {
    return {
      code: null,
      stdout: "",
      stderr: `gh could not start: ${
        error instanceof Error ? error.message : String(error)
      }`,
      timedOut: false,
    };
  }
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    try {
      child.kill("SIGKILL");
    } catch {
      // Already gone.
    }
  }, timeoutMs);
  try {
    const out = await child.output();
    const decode = (b: Uint8Array) => new TextDecoder().decode(b);
    return {
      code: timedOut ? null : out.code,
      stdout: decode(out.stdout),
      stderr: decode(out.stderr),
      timedOut,
    };
  } finally {
    clearTimeout(timer);
  }
};
