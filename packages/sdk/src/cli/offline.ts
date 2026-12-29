/** Text output for the offline commands, `replay` and `workspaces`. */
import type { Frame, ReplayEvent } from "../replay.js";
import type { ChangeSet, WorkspaceStore } from "../workspaces.js";

function detail(event: ReplayEvent): string {
  switch (event.type) {
    case "sandbox.run":
      if (event.outcome === "error") return "";

      return event.timedOut ? "timed out" : `exit ${event.exitCode ?? "none"}`;
    case "sandbox.start":
      return event.ready === undefined ? "" : event.ready ? "ready" : "not ready";
    case "sandbox.file":
      return event.operation;
    case "sandbox.preview":
      return `port ${event.port}`;
    case "sandbox.create":
    case "sandbox.connect":
    case "sandbox.pause":
    case "sandbox.resume":
    case "sandbox.snapshot":
    case "sandbox.close":
    case "sandbox.destroy":
      return "";
    default: {
      const exhaustive: never = event;

      return exhaustive;
    }
  }
}

export function formatFrame({ seq, event }: Frame): string {
  const failed = event.outcome === "error" ? ` failed: ${event.errorCode ?? "provider"}` : "";
  const line = `#${seq} ${new Date(event.timestamp).toISOString()} ${event.type} ${detail(event)}`;

  return `${line.trimEnd()}${failed} ${event.durationMs}ms\n`;
}

const named = (label: string | undefined) => (label === undefined ? "" : `  ${label}`);

export function formatStore(listing: Awaited<ReturnType<WorkspaceStore["list"]>>): string {
  const lines = [
    ...listing.saves.map(
      (save) =>
        `${save.id}  ${new Date(save.createdAt).toISOString()}  ${save.files} files, ${save.bytes} bytes${named(save.label)}`,
    ),
    ...listing.changes.map(
      (change) =>
        `${change.id}  ${new Date(change.createdAt).toISOString()}  ${change.state}${named(change.label)}`,
    ),
    ...listing.damaged.map((id) => `${id}  damaged`),
  ];

  return `${lines.join("\n") || "No saved workspaces"}\n`;
}

export function formatChange(change: ChangeSet): string {
  const parts = change.changes.map((item) => {
    switch (item.kind) {
      case "added":
      case "modified":
      case "removed":
        return item.patch;
      case "binary":
        return `Binary file ${item.change}: ${item.path}\n`;
      case "directory":
        return `Directory ${item.change}: ${item.path}\n`;
      case "mode":
        return `Mode ${item.before.toString(8)} -> ${item.after.toString(8)}: ${item.path}\n`;
      default: {
        const exhaustive: never = item;

        return exhaustive;
      }
    }
  });

  return `${change.id}${named(change.label)}\n${parts.join("") || "No changes\n"}`;
}
