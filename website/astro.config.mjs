// @ts-check
import { defineConfig } from "astro/config";
import { unified } from "@astrojs/markdown-remark";
import starlight from "@astrojs/starlight";
import starlightLinksValidator from "starlight-links-validator";
import rehypeStripAgentAsides from "./plugins/rehype-strip-agent-asides.mjs";
import rehypeLabelTaskList from "./plugins/rehype-label-task-list.mjs";
import rehypeWrapTables from "./plugins/rehype-wrap-tables.mjs";
import remarkSplitTranscripts from "./plugins/remark-split-transcripts.mjs";

// The docsxai documentation site, served at docsxai.dev.
// Static Astro + Starlight. The published content lives in
// src/content/docs/; internal working docs stay in the repo's docs/ tree
// and never ship here.
export default defineConfig({
  site: "https://docsxai.dev",
  trailingSlash: "always",
  // Remove "For agents" asides from the rendered HTML. The same guidance stays
  // in the page source and is served from the plaintext .md endpoint, so the
  // human site stays end-user-focused while agents still get it via llms.txt.
  // A `$ command` transcript becomes a command block and an output block, so the copy button
  // copies the command without its prompt.
  //
  // Smart punctuation is off. It turned `--flow` and `--fail-on` into an em dash plus the flag name
  // in the landing hero and in any code span the parser did not close, and the site's own copy
  // uses straight quotes and no typographic dashes.
  markdown: {
    processor: unified({
      remarkPlugins: [remarkSplitTranscripts],
      rehypePlugins: [rehypeStripAgentAsides, rehypeWrapTables, rehypeLabelTaskList],
      smartypants: false,
    }),
  },
  integrations: [
    starlight({
      title: "docsxai",
      description:
        "Screenshot docs that never go stale. Write a flow once and docsxai rebuilds every screenshot from your running app, byte for byte, with no agent in the run.",
      // Fail the build on broken internal links or heading anchors, so dead
      // links can never ship. This is the build-time "error boundary" for a
      // static docs site.
      plugins: [starlightLinksValidator()],
      // The branded 404 lives at src/pages/404.astro, a file-based route Astro
      // writes to 404.html. Starlight's own injected /404 route would collide
      // with it (an Astro route-conflict warning on every build), so it's
      // disabled and the page file is the single source of the 404.
      disable404Route: true,
      logo: {
        src: "./src/assets/docsxai-tile.svg",
      },
      components: {
        Footer: "./src/components/Footer.astro",
        Sidebar: "./src/components/Sidebar.astro",
      },
      favicon: "/favicon.svg",
      head: [
        { tag: "meta", attrs: { property: "og:image", content: "https://docsxai.dev/og.png" } },
        { tag: "meta", attrs: { property: "og:image:type", content: "image/png" } },
        { tag: "meta", attrs: { property: "og:image:width", content: "1200" } },
        { tag: "meta", attrs: { property: "og:image:height", content: "630" } },
        {
          tag: "meta",
          attrs: { property: "og:image:alt", content: "docsxai - deterministic screenshot docs" },
        },
        { tag: "meta", attrs: { property: "og:site_name", content: "docsxai" } },
        { tag: "meta", attrs: { name: "twitter:image", content: "https://docsxai.dev/og.png" } },
        {
          tag: "meta",
          attrs: { name: "twitter:image:alt", content: "docsxai - deterministic screenshot docs" },
        },
        { tag: "meta", attrs: { name: "twitter:card", content: "summary_large_image" } },
        {
          tag: "meta",
          attrs: { name: "theme-color", content: "#140d04", media: "(prefers-color-scheme: dark)" },
        },
        {
          tag: "meta",
          attrs: {
            name: "theme-color",
            content: "#fdfaf3",
            media: "(prefers-color-scheme: light)",
          },
        },
        {
          tag: "script",
          attrs: { type: "application/ld+json" },
          content: JSON.stringify({
            "@context": "https://schema.org",
            "@type": "SoftwareApplication",
            name: "docsxai",
            description:
              "Screenshot docs that never go stale. Write a flow once and docsxai rebuilds every screenshot from your running app, byte for byte, with no agent in the run.",
            applicationCategory: "DeveloperApplication",
            operatingSystem: "Node.js (>=26)",
            url: "https://docsxai.dev",
            license: "https://www.apache.org/licenses/LICENSE-2.0",
            offers: { "@type": "Offer", price: "0", priceCurrency: "USD" },
            author: { "@type": "Organization", name: "Kalebtec", url: "https://kalebtec.com" },
            sameAs: ["https://github.com/kalebteccom/docsxai"],
          })
            .replace(/</g, "\\u003c")
            .replace(/\u2028/g, "\\u2028")
            .replace(/\u2029/g, "\\u2029"),
        },
        { tag: "link", attrs: { rel: "icon", href: "/favicon.ico", sizes: "any" } },
        {
          tag: "link",
          attrs: { rel: "icon", type: "image/png", sizes: "32x32", href: "/favicon-32.png" },
        },
        {
          tag: "link",
          attrs: { rel: "icon", type: "image/png", sizes: "16x16", href: "/favicon-16.png" },
        },
        { tag: "link", attrs: { rel: "apple-touch-icon", href: "/apple-touch-icon.png" } },
      ],
      social: [
        {
          icon: "github",
          label: "GitHub",
          href: "https://github.com/kalebteccom/docsxai",
        },
      ],
      editLink: {
        baseUrl: "https://github.com/kalebteccom/docsxai/edit/main/website/",
      },
      customCss: [
        "@fontsource/poppins/500.css",
        "@fontsource/poppins/600.css",
        "@fontsource/poppins/700.css",
        "@fontsource/jetbrains-mono/400.css",
        "@fontsource/jetbrains-mono/500.css",
        "./src/styles/brand.css",
      ],
      expressiveCode: {
        themes: ["github-dark", "github-light"],
        // Code blocks take the site-wide scrollbar from brand.css; the theme's own webkit
        // scrollbar rules would override it in Safari with a fainter thumb.
        useThemedScrollbars: false,
        // Every code block wraps at phone width, with continuation lines indented, so a long
        // `docsxai init ... --auth manual-capture`, a transcript line or a JSON key reads without a
        // sideways scroll. The copy button still copies the text as written. A block that must
        // keep its columns (a table, ascii art) opts out with `wrap=false` on its fence, and
        // scripts/check-site-qa.test.mjs lists each one.
        defaultProps: { wrap: true, preserveIndent: true },
        styleOverrides: {
          borderRadius: "0.5rem",
          borderColor: "var(--docsx-code-border)",
          // Flat frames: no drop shadow under code blocks.
          frames: { frameBoxShadowCssValue: "none" },
          codeFontFamily: "var(--docsx-font-mono)",
        },
      },
      sidebar: [
        {
          label: "Start here",
          items: [
            { label: "Introduction", slug: "getting-started/introduction" },
            { label: "Installation", slug: "getting-started/installation" },
            { label: "Quickstart", slug: "getting-started/quickstart" },
          ],
        },
        {
          label: "Concepts",
          items: [
            { label: "Architecture", slug: "concepts/architecture" },
            { label: "The doc pack", slug: "concepts/doc-pack" },
            { label: "The browxai ecosystem", slug: "concepts/browxai-ecosystem" },
          ],
        },
        {
          label: "Guides",
          items: [
            { label: "Running against an app repo", slug: "guides/running-against-an-app-repo" },
            { label: "CI recipes", slug: "guides/ci-recipes" },
            { label: "Determinism and drift", slug: "guides/determinism-and-drift" },
            { label: "Themeable burned captions", slug: "guides/burn-theming" },
            { label: "Themed caption packs", slug: "guides/themed-caption-packs" },
            { label: "Placing burned annotations", slug: "guides/annotation-placement" },
            { label: "Writing plugins", slug: "guides/writing-plugins" },
            { label: "Security best practices", slug: "guides/security-best-practices" },
            { label: "Troubleshooting", slug: "guides/troubleshooting" },
          ],
        },
        {
          label: "Reference",
          items: [
            { label: "CLI", slug: "reference/cli" },
            { label: "Flow-file format", slug: "reference/flow-file" },
            { label: "Auth strategies", slug: "reference/auth-strategies" },
            { label: "Plugins", slug: "reference/plugins" },
            { label: "MCP tools", slug: "reference/mcp-tools" },
            { label: "Backend API", slug: "reference/backend-api" },
            { label: "Actionability contract", slug: "reference/actionability" },
            { label: "Screens pack manifest", slug: "reference/pack-manifest" },
          ],
        },
        {
          label: "Packages",
          items: [
            { label: "engine", slug: "packages/engine" },
            { label: "plugin", slug: "packages/plugin" },
            { label: "mcp", slug: "packages/mcp" },
            { label: "backend", slug: "packages/backend" },
            { label: "viewer", slug: "packages/viewer" },
            { label: "skill", slug: "packages/skill" },
            { label: "plugin-confluence", slug: "packages/plugin-confluence" },
            { label: "plugin-gitbook", slug: "packages/plugin-gitbook" },
            { label: "plugin-guru", slug: "packages/plugin-guru" },
            { label: "plugin-notion", slug: "packages/plugin-notion" },
            { label: "plugin-sharepoint", slug: "packages/plugin-sharepoint" },
            { label: "plugin-starlight", slug: "packages/plugin-starlight" },
          ],
        },
        {
          label: "Project",
          items: [
            { label: "Changelog", slug: "project/changelog" },
            { label: "Contributing", slug: "project/contributing" },
            { label: "Security", slug: "project/security" },
          ],
        },
      ],
      lastUpdated: true,
    }),
  ],
});
