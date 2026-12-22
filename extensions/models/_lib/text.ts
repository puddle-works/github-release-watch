/**
 * Makes text from GitHub or gh safe to show.
 *
 * @module
 */

/**
 * `text` as one line that can't do anything where it is shown: no control,
 * invisible or text-direction characters, no swamp expression, and at most
 * `max` characters.
 */
export function clean(text: string, max = 100): string {
  const line = text.replace(/\s+/gu, " ").replace(/[\p{Cc}\p{Cf}]/gu, "")
    .replaceAll("${{", "$ {{").trim();
  const chars = [...line];
  return chars.length > max ? `${chars.slice(0, max).join("")}…` : line;
}
