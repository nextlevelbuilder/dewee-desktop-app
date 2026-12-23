import { useT } from "../../runtime";
import { computerUseMessages } from "./messages";

/** Holds the agent's place in a translated line, where {@link AgentLine} then puts its name. */
export const AGENT_SLOT = "\u0000";

/**
 * A character that shows as something: not a space, a control or format character, one drawn as
 * nothing (such as U+3164) or the blank braille cell.
 */
export const VISIBLE = /[^\p{White_Space}\p{Cc}\p{Cf}\p{Default_Ignorable_Code_Point}\u2800]/u;

/** The longest name shown, as the host's `MAX_NAME_CHARS`. */
const MAX_NAME_CHARS = 80;

/** Double quotes and characters drawn like them, as the host's `DOUBLE_QUOTES`. */
const DOUBLE_QUOTES = /["“”„‟«»＂❝❞〝〞〟″]/g;

/**
 * An agent's own name made safe to put in quotes, by the host's rules (`shown_name` in
 * `consent.rs`): plain, bounded, and with nothing that could pass for the closing quote.
 * Undefined when the part shown has no visible character.
 */
export function quotableName(name: string): string | undefined {
  const chars = [
    ...name
      .replace(/\p{White_Space}+/gu, " ")
      .replace(/[\p{Cc}\p{Cf}]/gu, "")
      .replace(/ +/g, " ")
      .trim(),
  ];
  const kept = chars.slice(0, MAX_NAME_CHARS).join("");
  if (!VISIBLE.test(kept)) return undefined;
  return kept.replace(DOUBLE_QUOTES, "'") + (chars.length > MAX_NAME_CHARS ? "…" : "");
}

/**
 * `line` with the agent in the place of {@link AGENT_SLOT}. Its name is untrusted: it stands in
 * quotes and in its own direction isolate, so neither its words nor its letters change what the
 * line says. Give a name the host or {@link quotableName} made safe; without one, the line says
 * "An agent".
 */
export function AgentLine({ line, name }: { line: string; name: string | undefined }) {
  const t = useT(computerUseMessages);
  const [before, after] = line.split(AGENT_SLOT);
  return (
    <>
      {before}
      {name ? (
        <>
          “<bdi dir="auto">{name}</bdi>”
        </>
      ) : (
        t("barAnAgent")
      )}
      {after}
    </>
  );
}
