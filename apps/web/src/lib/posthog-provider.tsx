"use client";

import { useEffect } from "react";

import { loadPostHog, track } from "@/lib/posthog";

function trackHomeCopy(event: Event) {
  if (!(event instanceof CustomEvent) || !event.detail?.ok) return;

  if (event.detail.kind === "alternate") track("agent_prompt_copied");

  if (event.detail.kind === "install") {
    track("install_command_copied", { command: event.detail.command });
  }
}

/** Starts PostHog after hydration. */
export function PostHogProvider() {
  useEffect(() => {
    void loadPostHog()?.catch(() => {});
    document.addEventListener("sdk-home:copy", trackHomeCopy);

    return () => document.removeEventListener("sdk-home:copy", trackHomeCopy);
  }, []);

  return null;
}
