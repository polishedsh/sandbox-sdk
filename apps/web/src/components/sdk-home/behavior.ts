import { writeClipboard } from "../../lib/clipboard";
import { mountStars } from "./stars";
import { isSdkSlug } from "./sdks";

export function mountSdkHome(root: HTMLElement): () => void {
  const slug = root.dataset.sdk;
  const stopStars = isSdkSlug(slug) ? mountStars(root, slug) : () => {};
  const button = root.querySelector<HTMLButtonElement>("[data-sh-copy]");
  const field = button?.parentElement?.querySelector("textarea");
  const status = button?.parentElement?.querySelector('[role="status"]');

  if (!button || !field || !status) return stopStars;

  const label = button.textContent;
  const controller = new AbortController();
  const { signal } = controller;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let copying = false;

  const reset = () => {
    clearTimeout(timer);
    button.removeAttribute("data-sh-copied");
    button.textContent = label;
    status.textContent = "";
    field.hidden = true;
  };

  button.addEventListener(
    "click",
    async () => {
      if (copying) return;
      copying = true;
      const ok = await writeClipboard(field.value);
      copying = false;

      if (signal.aborted) return;

      reset();

      if (!ok) {
        status.textContent = "Copy failed. Copy the selected text.";
        field.hidden = false;
        field.focus({ preventScroll: true });
        field.select();

        return;
      }

      button.setAttribute("data-sh-copied", "");
      button.textContent = "Copied";
      status.textContent = "Agent prompt copied to clipboard.";
      timer = setTimeout(reset, 2000);
      button.dispatchEvent(
        new CustomEvent("sdk-home:copy", {
          bubbles: true,
          detail: { kind: button.dataset.shCopy, ok },
        }),
      );
    },
    { signal },
  );

  field.addEventListener(
    "keydown",
    (event) => {
      if (event.key !== "Escape") return;
      reset();
      button.focus({ preventScroll: true });
    },
    { signal },
  );

  return () => {
    stopStars();
    controller.abort();
    clearTimeout(timer);
  };
}
