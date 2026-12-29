import { sdks, type SdkSlug } from "./sdks";

// GitHub stargazers_count for polishedsh/{slug}-sdk, 2026-12-28 UTC.
export const initialStars = {
  social: 896,
  email: 522,
  domain: 374,
  sandbox: 124,
  sms: 14,
} satisfies Record<SdkSlug, number>;

function isCount(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

export function mountStars(root: HTMLElement, slug: SdkSlug): () => void {
  const count = root.querySelector("[data-sh-stars]");

  if (!count) return () => {};

  const link = count.closest("a");
  const key = `polishedsh:${slug}-sdk:stars`;

  const show = (stars: number) => {
    const text = stars.toLocaleString("en-US");
    count.textContent = text;
    link?.setAttribute(
      "aria-label",
      `${sdks[slug].name} on GitHub, ${text} ${stars === 1 ? "star" : "stars"}`,
    );
  };

  try {
    const cached: unknown = JSON.parse(localStorage.getItem(key) ?? "null");

    if (
      Array.isArray(cached) &&
      isCount(cached[0]) &&
      isCount(cached[1]) &&
      cached[1] > Date.now()
    ) {
      show(cached[0]);

      return () => {};
    }
  } catch {
    // Storage may be blocked or corrupt.
  }

  show(initialStars[slug]);
  const controller = new AbortController();
  const { signal } = controller;
  const timer = setTimeout(() => controller.abort(), 4000);

  async function refresh() {
    try {
      const url = `https://api.github.com/repos/polishedsh/${slug}-sdk`;
      const response = await fetch(url, { credentials: "omit", signal });

      if (!response.ok) return;
      const repo: unknown = await response.json();

      if (signal.aborted || !(repo instanceof Object) || !("stargazers_count" in repo)) return;
      const stars = repo.stargazers_count;

      if (!isCount(stars)) return;
      show(stars);
      localStorage.setItem(key, JSON.stringify([stars, Date.now() + 60 * 60 * 1000]));
    } catch {
      // Keep the displayed count if GitHub or storage is unavailable.
    } finally {
      clearTimeout(timer);
    }
  }

  void refresh();

  return () => {
    clearTimeout(timer);
    controller.abort();
  };
}
