import { useCertificateWarning } from "../features/start/use-certificate-warning";
import { useConnectionState, useRuntime, useT } from "../runtime";
import { useAppStatus } from "./app-status";
import { shellMessages } from "./messages";

type Tone = "ok" | "warn" | "bad" | "neutral";

const DOT: Record<Tone, string | undefined> = { ok: undefined, warn: "var(--warning)", bad: "var(--danger)", neutral: "var(--ink-3)" };

/** The runtime's connection status as one label and tone, shared by the top bar and the account menu. */
export function useConnectionStatus(): { label: string; tone: Tone } {
  const t = useT(shellMessages);
  const { transport } = useRuntime();
  const state = useConnectionState();
  const refused = useCertificateWarning() !== null;
  const degraded = useAppStatus((s) => Object.keys(s.degraded).length > 0);
  // The fixture transport never connects to anything; it must not look connected.
  const [label, tone]: [string, Tone] =
    transport.kind === "fixture"
      ? [t("demoConnection"), "neutral"]
      : state === "offline"
        ? [t("offline"), "bad"]
        : refused
          ? [t("certificateProblem"), "bad"]
          : state === "connected"
            ? degraded
              ? [t("degradedIndicator"), "warn"]
              : [t("connected"), "ok"]
            : state === "connecting"
              ? [t("connecting"), "warn"]
              : state === "reconnecting"
                ? [t("reconnecting"), "warn"]
                : [t("signedOut"), "neutral"];
  return { label, tone };
}

/** The status dot; decorative, always shown next to its label. */
export function ConnectionDot({ tone }: { tone: Tone }) {
  const dot = DOT[tone];
  return <span className="live" aria-hidden="true" style={dot ? { background: dot } : undefined} />;
}
