export const sdks = {
  social: { name: "Social SDK", href: "https://social-sdk.dev/", color: "#ffa783" },
  email: { name: "Email SDK", href: "https://email-sdk.dev/", color: "#a1c8ff" },
  domain: { name: "Domain SDK", href: "https://www.domain-sdk.dev/", color: "#c4acf9" },
  sandbox: { name: "Sandbox SDK", href: "https://sandbox-sdk.app/", color: "#98e1b7" },
  sms: { name: "SMS SDK", href: "https://www.sms-sdk.com/", color: "#ffda6f" },
} as const;

export type SdkSlug = keyof typeof sdks;

export const sdkSlugs = [
  "social",
  "email",
  "domain",
  "sandbox",
  "sms",
] as const satisfies readonly SdkSlug[];

export function isSdkSlug(value: string | undefined): value is SdkSlug {
  return sdkSlugs.some((slug) => slug === value);
}

export interface SdkHomeLink {
  readonly label: string;
  readonly href: string;
}

export interface SdkHomeContent {
  readonly slug: SdkSlug;
  readonly headline: readonly [first: string, accent: string];
  readonly description: string;
  readonly primary: SdkHomeLink;
  readonly agentPrompt: string;
}

export const markUrl = (slug: SdkSlug) => `/sdk-home/marks/${slug}.svg`;
export const githubUrl = (slug: SdkSlug) => `https://github.com/polishedsh/${slug}-sdk`;

export const isExternal = (href: string) => /^https?:\/\//.test(href);

/** Attributes for a content link: other sites open in a new tab. */
export const linkProps = (href: string) =>
  isExternal(href) ? { href, target: "_blank", rel: "noopener" } : { href };
