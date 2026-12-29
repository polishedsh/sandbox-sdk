import { defineComponents } from "blume";
import SiteLogo from "./components/SiteLogo.astro";
import SiteFooter from "./components/SiteFooter.astro";
import MarkdownActions from "./components/MarkdownActions.astro";
import ProviderTab from "./components/ProviderTab.astro";
import ProviderTabs from "./components/ProviderTabs.astro";

export default defineComponents({
  layout: { Logo: SiteLogo, Footer: SiteFooter, PageHeader: MarkdownActions },
  mdx: {
    ProviderTab,
    ProviderTabs,
  },
});
