import { defineConfig } from "blume";
import { posthog } from "blume/analytics";

import site from "../../vercel.json" with { type: "json" };
import { providerTabsMarkdown } from "./components/providers.ts";
import { sandboxDark } from "./themes/code";

type Redirect = NonNullable<Parameters<typeof defineConfig>[0]["redirects"]>[number];

const base = "/docs";

/**
 * The repo's vercel.json is the one list of redirects, and Vercel answers them
 * with real 308s. The ones that start and end in the docs come through here too,
 * written relative to the base as Blume expects, so `blume validate` checks each
 * target is a page and a host that skips vercel.json still gets a redirect page.
 */
const docsRedirects = site.redirects.flatMap(({ source, destination }): Redirect[] => {
  const from = withinBase(source);
  const to = withinBase(destination);

  return from && to ? [{ from, to, status: 308 }] : [];
});

function withinBase(path: string): string | undefined {
  if (path === base) return "/";

  return path.startsWith(`${base}/`) ? path.slice(base.length) : undefined;
}

const siteUrl = "https://sandbox-sdk.app";
const docs = `${siteUrl}${base}`;

const llmsDetails = `Use @opencoredev/sandbox-sdk 1.x. Check the installed version before editing. Read Markdown and cite the corresponding HTML page.

- [Quickstart](${docs}/getting-started/quickstart.md) runs offline with memory(). Expect true Hi.
- [Installation](${docs}/getting-started/installation.md) covers runtimes and peer packages.
- [Sandbox API](${docs}/reference/sandbox.md) and [capabilities](${docs}/reference/capabilities.md) cover methods and provider limits.
- [For agents](${docs}/getting-started/for-agents.md) explains verification and cleanup.
- [All pages](${docs}/llms-full.txt) contains the full text.

Append .md to a page URL or use [index.md](${docs}/index.md) for the overview. Keep credentials server-side. Ask before starting billable machines. Check result.ok for failed commands and SandboxError.code for provider failures.`;

export default defineConfig({
  title: "Sandbox SDK",
  description:
    "Give users and agents isolated workspaces to run commands, edit files, and preview apps from TypeScript.",
  lastModified: "git",
  logo: { image: "/logo.svg", text: "Sandbox SDK", href: siteUrl },
  content: {
    root: "content",
  },
  deployment: {
    base,
    site: siteUrl,
  },
  github: {
    owner: "polishedsh",
    repo: "sandbox-sdk",
    dir: "apps/docs",
  },
  redirects: docsRedirects,
  // The same PostHog project and settings as the landing page (apps/web/src/lib/posthog.ts),
  // so a visitor keeps one ID from / into /docs. Blume loads it in production builds only.
  analytics: [
    posthog({
      key: "phc_zxoHDZFt8NiXpZyfWXpHQnhxSd4h7xqgHkkpiyHgwPbq",
      defaults: "2026-08-30",
      capture_pageview: "history_change",
      capture_pageleave: true,
      capture_performance: { web_vitals: true, network_timing: false },
      autocapture: { capture_copied_text: false },
      disable_session_recording: true,
      disable_surveys: true,
      enable_heatmaps: false,
      capture_dead_clicks: false,
      respect_dnt: true,
      person_profiles: "identified_only",
    }),
  ],
  navigation: {
    repo: false,
    sidebar: {
      display: "group",
      items: [
        {
          label: "Getting started",
          collapsed: false,
          items: [
            { label: "Overview", root: "/", icon: "home" },
            { label: "Installation", root: "/getting-started/installation", icon: "package" },
            { label: "Quickstart", root: "/getting-started/quickstart", icon: "rocket" },
            {
              label: "Choose a provider",
              root: "/getting-started/choose-a-provider",
              icon: "route",
            },
            { label: "For agents", root: "/getting-started/for-agents", icon: "file-text" },
          ],
        },
        {
          label: "Guides",
          collapsed: false,
          icon: "book-open",
          items: [
            {
              label: "Give your agent a sandbox",
              root: "/guides/give-your-agent-a-sandbox",
              icon: "bot",
            },
            {
              label: "Build an AI app builder",
              root: "/guides/build-an-ai-app-builder",
              icon: "wand-sparkles",
            },
            { label: "One sandbox per user", root: "/guides/per-user-sandboxes", icon: "users" },
            {
              label: "Dev servers and previews",
              root: "/guides/dev-servers-and-previews",
              icon: "monitor-play",
            },
            {
              label: "Test with memory()",
              root: "/guides/testing-with-memory",
              icon: "flask-conical",
            },
            {
              label: "Save, roll back and replay",
              root: "/guides/workspaces",
              icon: "folder",
            },
            {
              label: "Machine size and network",
              root: "/guides/machine-size-and-network",
              icon: "gauge",
            },
            { label: "Clean up sandboxes", root: "/guides/cleanup", icon: "trash-2" },
          ],
        },
        {
          label: "Providers",
          icon: "server",
          collapsed: true,
          items: [
            { label: "Compare providers", root: "/providers", icon: "table-2" },
            { label: "Local (Docker)", root: "/providers/local", icon: "/integrations/docker.svg" },
            {
              label: "Local (agentOS)",
              root: "/providers/agentos",
              icon: "/integrations/agentos.svg",
            },
            { label: "E2B", root: "/providers/e2b", icon: "/integrations/e2b.svg" },
            {
              label: "Vercel Sandbox",
              root: "/providers/vercel",
              icon: "/integrations/vercel.svg",
            },
            { label: "Modal", root: "/providers/modal", icon: "/integrations/modal.svg" },
            { label: "Baseten", root: "/providers/baseten", icon: "/integrations/baseten.svg" },
            { label: "Beam", root: "/providers/beam", icon: "zap" },
            {
              label: "Instabox",
              root: "/providers/instabox",
              icon: "/integrations/instabox.svg",
            },
            { label: "Archil", root: "/providers/archil", icon: "hard-drive" },
            {
              label: "Maritime",
              root: "/providers/maritime",
              icon: "/integrations/maritime.svg",
            },
            {
              label: "microsandbox",
              root: "/providers/microsandbox",
              icon: "/integrations/microsandbox.svg",
            },
            { label: "Styne", root: "/providers/styne", icon: "/integrations/styne.svg" },
            { label: "Buddy", root: "/providers/buddy", icon: "/integrations/buddy.svg" },
            { label: "Agent 37", root: "/providers/agent37", icon: "/integrations/agent37.svg" },
            { label: "Daytona", root: "/providers/daytona", icon: "/integrations/daytona.svg" },
            { label: "Upstash Box", root: "/providers/upstash", icon: "/integrations/upstash.svg" },
            { label: "Railway", root: "/providers/railway", icon: "/integrations/railway.svg" },
            { label: "Boat", root: "/providers/boat", icon: "/integrations/boat.svg" },
            {
              label: "Sandboxer",
              root: "/providers/sandboxer",
              icon: "/integrations/sandboxer.svg",
            },
            { label: "Luxor", root: "/providers/tenki", icon: "/integrations/tenki.svg" },
            {
              label: "Superserve",
              root: "/providers/superserve",
              icon: "/integrations/superserve.svg",
            },
            { label: "boxd", root: "/providers/boxd", icon: "/integrations/boxd.svg" },
            {
              label: "Freestyle",
              root: "/providers/freestyle",
              icon: "/integrations/freestyle.svg",
            },
            { label: "Memory", root: "/providers/memory", icon: "memory-stick" },
            { label: "Community providers", root: "/providers/community", icon: "users" },
            { label: "Write a provider", root: "/providers/custom", icon: "plug" },
          ],
        },
        {
          label: "Integrations",
          root: "/integrations",
          icon: "blocks",
          items: [
            { label: "All integrations", root: "/integrations", icon: "layout-grid" },
            {
              label: "Agent frameworks",
              icon: "bot",
              collapsed: false,
              items: [
                { label: "AI SDK", root: "/integrations/ai-sdk", icon: "/integrations/vercel.svg" },
                { label: "Mastra", root: "/integrations/mastra", icon: "/integrations/mastra.svg" },
                {
                  label: "OpenAI Agents",
                  root: "/integrations/openai-agents",
                  icon: "/integrations/openai.svg",
                },
                { label: "MCP", root: "/integrations/mcp", icon: "plug" },
              ],
            },
            {
              label: "Web frameworks",
              icon: "app-window",
              collapsed: false,
              items: [
                {
                  label: "Next.js",
                  root: "/integrations/nextjs",
                  icon: "/integrations/nextjs.svg",
                },
                { label: "Hono", root: "/integrations/hono", icon: "/integrations/hono.svg" },
                {
                  label: "Cloudflare Workers",
                  root: "/integrations/cloudflare-workers",
                  icon: "cloud",
                },
              ],
            },
          ],
        },
        {
          label: "Concepts",
          icon: "shapes",
          items: [
            { label: "How it works", root: "/concepts/how-it-works", icon: "network" },
            {
              label: "Sandboxes and keys",
              root: "/concepts/sandboxes-and-keys",
              icon: "key-round",
            },
            { label: "Running commands", root: "/concepts/running-commands", icon: "terminal" },
            {
              label: "Processes and previews",
              root: "/concepts/processes-and-previews",
              icon: "activity",
            },
            { label: "Files and git", root: "/concepts/files-and-git", icon: "folder-git-2" },
            {
              label: "Lifecycle and cleanup",
              root: "/concepts/lifecycle-and-cleanup",
              icon: "timer",
            },
          ],
        },
        {
          label: "API reference",
          icon: "library",
          items: [
            { label: "Sandbox API", root: "/reference/sandbox", icon: "box" },
            { label: "CLI", root: "/reference/cli", icon: "terminal" },
            { label: "Native API", root: "/reference/native", icon: "plug" },
            { label: "Agent tools", root: "/reference/agent-tools", icon: "wrench" },
            { label: "Errors", root: "/reference/errors", icon: "triangle-alert" },
            { label: "Capabilities", root: "/reference/capabilities", icon: "list-checks" },
            { label: "Benchmarks", root: "/reference/benchmarks", icon: "chart-no-axes-column" },
            { label: "Security", root: "/reference/security", icon: "shield" },
            { label: "FAQ", root: "/reference/faq", icon: "circle-help" },
          ],
        },
        { label: "Upgrade from 0.2", root: "/upgrade-from-0-2", icon: "arrow-up-circle" },
      ],
    },
  },
  theme: {
    mode: "dark",
    toggle: false,
    radius: "none",
    accent: "#98e1b7",
    action: "#98e1b7",
    background: "#0b0b0c",
    fonts: {
      display: "geist",
      body: "geist",
      mono: "geist-mono",
    },
  },
  markdown: {
    code: {
      theme: { light: sandboxDark, dark: sandboxDark },
    },
  },
  agents: {
    llmsTxt: { details: llmsDetails },
    markdownComponents: { ProviderTabs: providerTabsMarkdown },
  },
  seo: {
    og: {
      enabled: true,
      site: "sandbox-sdk.app/docs",
      logo: "/logo.svg",
      palette: {
        accent: "#98e1b7",
        background: "#0b0b0c",
        foreground: "#ecebe8",
        muted: "#8d8e93",
        border: "#23252a",
      },
    },
  },
});
