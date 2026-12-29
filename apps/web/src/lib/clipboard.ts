export async function writeClipboard(value: string) {
  try {
    await navigator.clipboard.writeText(value);

    return true;
  } catch {
    // Clipboard access is blocked on plain http and in some embedded browsers.
    const previous = document.activeElement;
    const field = document.createElement("textarea");
    field.style.cssText = "position:fixed;top:0;opacity:0;font-size:16px";
    field.value = value;
    document.body.append(field);

    try {
      field.select();

      return document.execCommand("copy");
    } catch {
      return false;
    } finally {
      field.remove();

      if (previous instanceof HTMLElement) previous.focus({ preventScroll: true });
    }
  }
}
