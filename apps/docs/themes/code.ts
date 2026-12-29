import type { CodeTheme } from "blume/markdown";

export const sandboxDark = {
  name: "sandbox-dark",
  type: "dark",
  colors: {
    "editor.background": "#111214",
    "editor.foreground": "#ecebe8",
  },
  tokenColors: [
    { settings: { foreground: "#ecebe8" } },
    {
      scope: ["comment", "punctuation.definition.comment"],
      settings: { foreground: "#95979d", fontStyle: "italic" },
    },
    {
      scope: [
        "keyword",
        "storage",
        "storage.type",
        "storage.modifier",
        "keyword.control",
        "keyword.operator.new",
        "keyword.operator.expression",
        "variable.language",
      ],
      settings: { foreground: "#98e1b7" },
    },
    {
      scope: [
        "string",
        "string.template",
        "punctuation.definition.string",
        "markup.inline.raw",
        "string.regexp",
      ],
      settings: { foreground: "#c9b58a" },
    },
    {
      scope: ["constant.numeric", "constant.language", "constant.character"],
      settings: { foreground: "#95979d" },
    },
    {
      scope: ["punctuation", "meta.brace", "keyword.operator"],
      settings: { foreground: "#8d8e93" },
    },
  ],
} satisfies CodeTheme;
