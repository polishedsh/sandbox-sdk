import Link from "next/link";
import Image from "next/image";
import { navigation, projectLinks } from "@/app/(home)/site";
import type { ReactNode } from "react";

import { initialStars } from "./stars";
import { icons, type IconName } from "./icons";
import {
  githubUrl,
  linkProps,
  markUrl,
  sdks,
  sdkSlugs,
  type SdkHomeContent,
  type SdkSlug,
} from "./sdks";
import { FilePreview } from "./FilePreview";
import { SdkHomeMount } from "./SdkHomeMount";
import styles from "./theme.module.css";

function Icon({ id }: { id: IconName }) {
  return (
    <svg
      className={styles.shIcon}
      data-icon={id}
      viewBox="0 0 24 24"
      aria-hidden="true"
      dangerouslySetInnerHTML={{ __html: icons[id] }}
    />
  );
}

function Mark({ slug }: { slug: SdkSlug }) {
  return (
    <Image
      unoptimized
      className={styles.shMark}
      src={markUrl(slug)}
      alt=""
      width={24}
      height={24}
    />
  );
}

export interface SdkHomeProps {
  content: SdkHomeContent;
  children?: ReactNode;
  /** Use "div" when a parent layout already renders <main>. */
  as?: "main" | "div";
}

export function SiteHeader({ current }: { current: "/" | "/blog" }) {
  const slug = "sandbox";
  const { name } = sdks[slug];

  return (
    <header className={styles.shHeader}>
      <Link className={styles.shSummary} href="/">
        <Mark slug={slug} />
        {name}
      </Link>
      <nav className={styles.shNav} aria-label="Main">
        {navigation.map(({ href, label }) => (
          <a key={href} href={href} aria-current={current === href ? "page" : undefined}>
            {label}
          </a>
        ))}
      </nav>
      <a
        className={`${styles.shGithubLink} ${styles.shPill}`}
        {...linkProps(githubUrl(slug))}
        aria-label={`${name} on GitHub, ${initialStars[slug]} stars`}
      >
        <Icon id="github" />
        <span>GitHub</span>
        <svg aria-hidden="true" width="15" height="15" viewBox="0 0 24 24" fill="currentColor">
          <path d="m12 2 3.1 6.3 7 1-5.1 5 1.2 7L12 18l-6.2 3.3 1.2-7-5.1-5 7-1z" />
        </svg>
        <span data-sh-stars="">{initialStars[slug]}</span>
      </a>
    </header>
  );
}

export function SiteFooter() {
  return (
    <footer data-sdk-footer="">
      <nav aria-label="Project">
        <Link href="/">
          <Mark slug="sandbox" />
          Sandbox SDK
        </Link>
        {projectLinks.map(({ href, label }) => (
          <a key={href} {...linkProps(href)}>
            {label}
          </a>
        ))}
      </nav>
      <nav aria-label="Other SDKs">
        <span>Other SDKs</span>
        {sdkSlugs
          .filter((id) => id !== "sandbox")
          .map((id) => (
            <a key={id} {...linkProps(sdks[id].href)}>
              <Mark slug={id} />
              {sdks[id].name}
            </a>
          ))}
        <small>© 2026 Polished · MIT License</small>
      </nav>
    </footer>
  );
}

export function BlogLayout({ children }: { children: ReactNode }) {
  return (
    <div className={styles.sdkHome} data-sdk="sandbox">
      <SiteHeader current="/blog" />
      <div className={styles.shSlot}>{children}</div>
      <SiteFooter />
      <SdkHomeMount />
    </div>
  );
}

export function SdkHome({ content, children, as: Main = "main" }: SdkHomeProps) {
  const { slug, agentPrompt } = content;

  return (
    <div className={styles.sdkHome} data-sdk={slug}>
      <SiteHeader current="/" />
      <Main className={styles.shMain}>
        <div className={styles.shSplit}>
          <div className={styles.shAside}>
            <div className={styles.shHero}>
              <h1>
                {content.headline[0]}
                <br />
                <span>{content.headline[1]}</span>
              </h1>
              <p>{content.description}</p>
              <div className={styles.shActions}>
                <a
                  className={`${styles.shPill} ${styles.shPrimary}`}
                  {...linkProps(content.primary.href)}
                >
                  {content.primary.label}
                </a>
                <a className={styles.shJump} href="#example">
                  View example
                </a>
              </div>
            </div>
          </div>

          <div className={styles.shArticle}>
            <section
              className={styles.shExample}
              id="example"
              tabIndex={-1}
              aria-label="File example"
            >
              <div id="sdk-example" tabIndex={-1}>
                <FilePreview />
              </div>
              <div className={styles.shPrompt}>
                <button type="button" data-sh-copy="alternate" aria-label="Copy agent prompt">
                  Copy agent prompt
                </button>
                <span role="status" />
                <textarea
                  hidden
                  readOnly
                  aria-label="Agent prompt for manual copying"
                  defaultValue={agentPrompt}
                  rows={4}
                />
              </div>
            </section>
            {children && <div className={styles.shSlot}>{children}</div>}
          </div>
        </div>
      </Main>

      <SiteFooter />
      <SdkHomeMount />
    </div>
  );
}
