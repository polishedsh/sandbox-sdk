import { DOCS } from "./site";
import styles from "./home.module.css";

const providers = [
  ["memory", "Memory", "Offline tests"],
  ["local", "Docker", "Local Linux"],
  ["agentos", "agentOS", "Run locally without Docker"],
  ["e2b", "E2B", "Pause with memory"],
  ["vercel", "Vercel", "Use Vercel project OIDC"],
  ["daytona", "Daytona", "Set CPU, memory and disk size"],
  ["modal", "Modal", "Build reusable image templates"],
  ["railway", "Railway", "Save filesystem checkpoints"],
  ["baseten", "Baseten", "Keep memory on standby"],
  ["beam", "Beam", "Take memory snapshots"],
  ["instabox", "Instabox", "Pause a Firecracker VM"],
  ["archil", "Archil", "Open an interactive terminal"],
  ["maritime", "Maritime", "Share a private preview by token"],
  ["buddy", "Buddy", "Protect previews with Basic auth"],
  ["agent37", "Agent 37", "Save a stopped fork"],
  ["styne", "Styne", "Save named snapshots"],
  ["microsandbox", "microsandbox", "Choose a microVM tier"],
  ["upstash", "Upstash Box", "Keep files between sessions"],
  ["sandboxer", "Sandboxer", "Pause an Ubuntu microVM"],
  ["boat", "Boat", "Keep a VM for a long-running agent"],
  ["tenki", "Luxor", "Snapshot disk and memory"],
  ["superserve", "Superserve", "Restore a Firecracker snapshot"],
  ["boxd", "boxd", "Resume a persistent VM"],
  ["freestyle", "Freestyle", "Block outbound traffic by default"],
] as const;

function Choices({ items }: { items: readonly (typeof providers)[number][] }) {
  return (
    <ul className={styles.choices}>
      {items.map(([slug, name, task]) => (
        <li key={slug}>
          <a href={`${DOCS.providers}/${slug}`}>
            <strong>{name}</strong>
            <span>{task}</span>
          </a>
        </li>
      ))}
    </ul>
  );
}

export function ProviderGuide() {
  return (
    <section className={styles.providers}>
      <div className={styles.heading}>
        <h2>Choose a provider</h2>
        <a href={DOCS.capabilities}>Compare capabilities</a>
        <a href="https://aisandboxbench.com/providers/">Cost and startup time</a>
      </div>
      <Choices items={providers.slice(0, 8)} />
      <details>
        <summary>More providers ({providers.length - 8})</summary>
        <Choices items={providers.slice(8)} />
      </details>
    </section>
  );
}
