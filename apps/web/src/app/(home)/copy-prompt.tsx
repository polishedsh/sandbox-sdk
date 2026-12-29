"use client";

import { useCallback, useState } from "react";
import { writeClipboard } from "@/lib/clipboard";

import { track } from "@/lib/posthog";

import { AGENT_PROMPT } from "./agent-prompt";
import styles from "./paper.module.css";

const AGENTS = ["claude", "chatgpt", "grok", "cursor"] as const;

/** Copies a ready-made prompt for Claude Code, Codex, Grok or Cursor, with their marks stacked in front. */
export function CopyPrompt() {
  const [state, setState] = useState<"idle" | "copied" | "failed">("idle");

  const copy = useCallback(async () => {
    const ok = await writeClipboard(AGENT_PROMPT);
    setState(ok ? "copied" : "failed");

    if (ok) track("agent_prompt_copied");

    window.setTimeout(() => setState("idle"), 1800);
  }, []);

  return (
    <>
      <button
        type="button"
        className={styles.prompt}
        data-copied={state === "copied" || undefined}
        onClick={copy}
        aria-label="Copy quick start prompt for your agent"
      >
        <span className={styles.agents} aria-hidden="true">
          {AGENTS.map((a) => (
            <i key={a} className={`${styles.agent} ${styles[a]}`} />
          ))}
        </span>
        <span className={styles.promptLabel}>
          <span>{state === "failed" ? "Couldn't copy, try again" : "Copy quick start prompt"}</span>
          <span className={styles.promptDone}>Copied to clipboard</span>
        </span>
      </button>
      <span className={styles.srOnly} role="status">
        {state === "copied"
          ? "Prompt copied to clipboard"
          : state === "failed"
            ? "Copy failed"
            : ""}
      </span>
    </>
  );
}
