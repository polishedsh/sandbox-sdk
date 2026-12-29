import { scrubCredentials, type Redactor } from "./errors.js";

/** Files that exist to hold credentials. Checked-in templates such as `.env.example` are fine. */
const secretFile =
  /^(?:\.env(?:\.(?!example$|sample$|template$).+)?|\.netrc|\.npmrc|\.pypirc|\.git-credentials|id_(?:rsa|dsa|ecdsa|ed25519)|.+\.(?:pem|p12|pfx))$/i;

/**
 * Text that is a credential by its own shape. Narrower than `scrubCredentials`, which also removes
 * every URL and `token: string` and so would refuse most source code.
 */
const secretText = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  // Start at the delimiter. Scanning for a scheme at each word boundary rescans long dotted text.
  /:\/\/[^\s/:@"'`$<{]+:[^\s/@"'`$<{]+@/i,
  /\b(?:sk|pk|rk)[-_](?:live|test|proj|ant)[-_][A-Za-z0-9_-]{12,}/,
  /\bsk-[A-Za-z0-9]{20,}/,
  /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|glpat-[A-Za-z0-9_-]{16,})/,
  /\b(?:npm_[A-Za-z0-9]{30,}|xox[abeoprs]-[A-Za-z0-9-]{10,}|AIza[A-Za-z0-9_-]{30,})/,
  /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/,
  /\bBearer\s+[A-Za-z0-9._~+/-]{20,}/i,
];

/**
 * A credential name given a value of 16 or more characters with a letter and a digit. Group 1 is the opening
 * quote, 2 the value, 3 an opening parenthesis with a short first argument. The value is only looked at,
 * not consumed, so a name inside it is still found, and only so far, so the search stays linear.
 */
const assignment =
  /(?:api[-_]?key|access[-_]?token|token|password|secret)["']?\s*[:=]\s*(["']?)(?=[^\s"',;]{0,512}\d)(?=[^\s"',;]{0,512}[A-Za-z])(?=([A-Za-z0-9_+/=.-]{16,512})(\([^\s"',;()]{0,15}(?![^\s"',;()]))?)/gi;

/** An identifier made of words: `randomBytes`, `S3_ACCESS_KEY_V2`. Random text has more runs of digits. */
const isName = (text: string) =>
  text.length <= 64 &&
  (/^[A-Za-z_]+\d{0,3}[A-Za-z_]*$/.test(text) ||
    /^[A-Z]+\d{0,3}[A-Z]*(?:_[A-Z]*\d{0,3}[A-Z]*)+$/.test(text));

/**
 * Whether an unquoted value is code that fetches or makes a secret: a call such as `crypto.randomBytes(32)`,
 * or an environment lookup such as `process.env.API_KEY_V2`. Any other dotted text could be a literal.
 */
function isExpression(value: string, isCall: boolean): boolean {
  const names = value.split(".");

  return names.every(isName) && (isCall || names.at(-2) === "env");
}

const credentialName = String.raw`(?:api[-_]?key|access[-_]?token|token|password|secret)`;

/** What can close a name: `"password"`, `env["TOKEN"]`, `getenv("TOKEN")`, `token!`. */
const nameEnd = String.raw`(?:\\*["'\x60])?[\])]{0,2}(?:!(?!=))?`;

/** A TypeScript, Python or Rust type and the `=` after it: `: string | undefined =`, `: Optional[str] =`. */
const annotated = String.raw`\??\s*:(?:[^=;,(){}<\[\n"'\x60]|<[^>\n]{0,80}>|\[[^\]\n]{0,80}\]){1,120}=`;

/** `process.env.TOKEN`, `env["TOKEN"]`, `os.getenv("TOKEN")`, `(value as string)`. */
const operand = String.raw`(?:await\s+)?(?:[\w$.!]|\?\.|\[[^\]\n]{0,120}\]|\([^()\n]{0,120}\)){1,120}`;

const quoteMark = String.raw`\\*("""|'''|["'\x60])`;

/** An environment lookup up to its default: `os.getenv("NAME", `. */
const envLookup = (name: string) =>
  String.raw`env(?:iron)?(?:\.get)?\(\s*["'\x60]${name}["'\x60]\s*,\s*`;

/**
 * A credential name with a quoted value: assigned, behind a type, or as the fallback of `||`, `??`, `or` or an
 * environment lookup. A match ends at the opening quote, group 1. Every repeat that could overlap another is
 * bounded, so the search stays linear.
 */
const quotedValues = [
  String.raw`${credentialName}${nameEnd}(?:${annotated}|\s*(?::?=|\|\|=?|\?\?=?|\??:)|(?<=[\])])\s+or\b)\s*(?:\(\s*){0,4}(?:${operand}(?:\s*(?:\|\||\?\?)|\s+or\b)\s*(?:\(\s*){0,4}){0,8}(?:[\w.]{0,40}${envLookup(String.raw`[\w.-]{1,120}`)})?[rbfu]{0,2}${quoteMark}`,
  String.raw`${envLookup(String.raw`[\w.-]{0,60}${credentialName}[\w.-]{0,20}`)}[rbfu]{0,2}${quoteMark}`,
].map((source) => new RegExp(source, "gi"));

/** Nothing, or only a reference to a value kept elsewhere: `${token}`, `${{ secrets.TOKEN }}`, `$TOKEN`. */
const reference = /^(?:\$\{\{?[\w\s.[\]()?!]*\}?\}|\$[A-Z_][A-Z0-9_]*)?$/;

/** What follows a quote that ended a string: `"Password: ")` or `"token: " + value`. */
const afterString = /^\s*(?:[+,;)\]}\r\n]|$)/;

/** The same for code in prose, where text goes on: a `token=` value. */
const afterCode = /^(?:[\s.:]|$)/;

/** Whether the value after an opening quote at `start` is written out in the text. */
function isLiteral(text: string, quote: string, start: number): boolean {
  const rest = text.slice(start, start + 256);
  const end = rest.indexOf(quote);

  if (end >= 0 && reference.test(rest.slice(0, end).replace(/\\+$/, ""))) return false;

  // In `"Password: " + name` the quote after the name ends a string that began earlier on the line.
  const ends = (mark: string, after: string) => {
    if (!afterString.test(after) && !(mark === "`" && afterCode.test(after))) return false;
    const line = text.slice(Math.max(0, start - 1_000), start - 1);

    return line.slice(line.lastIndexOf("\n") + 1).split(mark).length % 2 === 0;
  };

  return !(ends(quote, rest) || (/^["'`]/.test(rest) && ends(rest.charAt(0), rest.slice(1))));
}

/** Whether text holds a credential. Run it on the original: scrubbing or cutting first can hide the name. */
export function looksLikeCredential(text: string): boolean {
  if (secretText.some((pattern) => pattern.test(text))) return true;

  for (const [, quote, value = "", call] of text.matchAll(assignment))
    if (quote || !isExpression(value, call !== undefined)) return true;

  for (const pattern of quotedValues)
    for (const { 0: whole, 1: quote = "", index } of text.matchAll(pattern))
      if (isLiteral(text, quote, index + whole.length)) return true;

  return false;
}

/** Whether text holds a secret registered with the sandbox, or looks like a credential. */
export function isSensitiveText(redactor: Redactor, text: string): boolean {
  return redactor.text(text) !== text || looksLikeCredential(text);
}

/** Text for a message or a record: withheld whole when any of it is sensitive. */
export function safeText(redactor: Redactor, text: string): string {
  return isSensitiveText(redactor, text) ? "[REDACTED]" : scrubCredentials(text);
}

/** Whether a file's name or bytes suggest a secret. Binary files are searched for their ASCII parts. */
export function isSensitiveFile(redactor: Redactor, path: string, data: Uint8Array): boolean {
  return (
    secretFile.test(path.slice(path.lastIndexOf("/") + 1)) ||
    isSensitiveText(redactor, path) ||
    isSensitiveText(redactor, new TextDecoder().decode(data))
  );
}

/** The file's text, or undefined when its bytes are not plain UTF-8 text. */
export function textOf(data: Uint8Array): string | undefined {
  if (data.includes(0)) return undefined;

  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(data);
  } catch {
    return undefined;
  }
}
