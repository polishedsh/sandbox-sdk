/** Synthetic credentials in source code. The values are ordinary words, so nothing here is a real secret. */
export const credentialSources: [name: string, path: string, text: string, value: string][] = [
  ["a TypeScript password", "a.ts", `const password: string = "plainword";`, "plainword"],
  ["a TypeScript API key", "b.ts", `const apiKey: string | undefined = "tiny";`, "tiny"],
  ["a Python password", "c.py", `password: Optional[str] = 'correct horse'`, "correct horse"],
  ["an env || fallback", "d.ts", `connect(process.env.DB_PASSWORD || "fallback");`, "fallback"],
  ["an env ?? fallback", "e.ts", `const value = process.env.API_TOKEN ?? "nullish";`, "nullish"],
];
