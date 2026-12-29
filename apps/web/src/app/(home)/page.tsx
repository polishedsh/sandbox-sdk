import Link from "next/link";
import type { Metadata } from "next";
import { ProviderGuide } from "./provider-guide";

import { SdkHome } from "@/components/sdk-home/SdkHome";
import type { SdkHomeContent } from "@/components/sdk-home/sdks";
import { socialImage } from "@/lib/shared";

import { AGENT_PROMPT } from "./agent-prompt";
import { DOCS, GITHUB, NPM, SCHEMA_IDS } from "./site";
import styles from "./home.module.css";

const title = "Sandbox SDK | Isolated workspaces for users and AI agents";

const description =
  "Create isolated workspaces for users and AI agents in TypeScript. Run commands, edit files and serve previews locally or in a cloud sandbox.";

export const metadata: Metadata = {
  title: { absolute: title },
  description,
  openGraph: {
    title,
    description,
    url: "/",
    siteName: "Sandbox SDK",
    type: "website",
    images: [socialImage],
  },
  twitter: { card: "summary_large_image", title, description, images: [socialImage] },
};

const content = {
  slug: "sandbox",
  headline: ["Isolated workspaces", "for users and agents."],
  description:
    "Run commands, edit files and serve previews with one TypeScript API, locally or in the cloud.",
  primary: { label: "Get started", href: DOCS.quickstart },
  agentPrompt: AGENT_PROMPT,
} satisfies SdkHomeContent;

// The app itself, on the homepage only. Free and MIT licensed; no ratings, because
// there are none to cite. "<" is escaped so a value can't close the script tag.
const applicationJsonLd = JSON.stringify({
  "@context": "https://schema.org",
  "@type": "SoftwareApplication",
  "@id": SCHEMA_IDS.application,
  name: "Sandbox SDK",
  description:
    "One TypeScript API for sandboxes on E2B, Daytona, Vercel Sandbox, Docker and more: run commands, edit files and serve previews for AI agents and per-user environments.",
  url: "https://sandbox-sdk.app",
  applicationCategory: "DeveloperApplication",
  operatingSystem: "Any (Node.js 22+ or Bun 1.3+)",
  downloadUrl: NPM,
  installUrl: NPM,
  license: "https://opensource.org/licenses/MIT",
  isAccessibleForFree: true,
  offers: { "@type": "Offer", price: "0", priceCurrency: "USD" },
  publisher: { "@id": SCHEMA_IDS.organization },
  isPartOf: { "@id": SCHEMA_IDS.website },
  sameAs: [GITHUB],
}).replace(/</g, "\\u003c");

export default function HomePage() {
  return (
    <div>
      <script type="application/ld+json" dangerouslySetInnerHTML={{ __html: applicationJsonLd }} />
      <a href="#sdk-example" className={styles.skip}>
        Skip to example
      </a>
      <SdkHome content={content}>
        <ProviderGuide />
        <section className={styles.guides}>
          <h2>Build with Sandbox SDK</h2>
          <div>
            <Link href="/blog/sandbox-tool-starters">Generate an agent starter</Link>
            <a href={DOCS.commands}>Run commands</a>
            <a href={DOCS.files}>Edit files and clone repos</a>
            <a href={DOCS.previews}>Serve a preview</a>
            <a href={DOCS.testing}>Test in memory</a>
            <a href={DOCS.cleanup}>Clean up sandboxes</a>
          </div>
        </section>
      </SdkHome>
    </div>
  );
}
