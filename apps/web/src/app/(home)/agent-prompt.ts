const QUICKSTART_MD = "https://sandbox-sdk.app/docs/getting-started/quickstart.md";

/** What a coding agent needs to add Sandbox SDK to a project, ready to paste. */
export const AGENT_PROMPT = `Add Sandbox SDK (@opencoredev/sandbox-sdk) to this project so it can run code in isolated sandboxes.

1. Install it with the project's package manager, for example \`npm install @opencoredev/sandbox-sdk\`. Install a provider's own SDK only for the providers you use, such as \`@vercel/sandbox\`.
2. Read the quickstart before writing code: ${QUICKSTART_MD}
3. Create sandboxes with \`await using box = await createSandbox(provider)\` so they are cleaned up when the scope ends.
4. A command that exits non-zero resolves with \`ok: false\`; check \`result.ok\` instead of catching errors.
5. Use the \`memory()\` provider from \`@opencoredev/sandbox-sdk/memory\` in tests: no network and no API key.
6. Keep provider API keys on the server. Never send them to the browser.`;
