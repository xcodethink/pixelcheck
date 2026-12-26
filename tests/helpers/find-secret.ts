/** Looks for a secret in what PixelCheck has said and written, in every form it could have there. */
import * as fs from "node:fs";
import * as path from "node:path";

/** Reads differently in each of the encodings it is looked for in. */
export const PASSWORD = 'Wd7 "k\\q&é+9';

/** As it is, in JSON, in JSON inside JSON, in an address, in a form, and in Base64. */
function formsOf(secret: string): string[] {
  const bytes = Buffer.from(secret);
  // Base64 reads differently at each of three offsets; the ends depend on what is next to it.
  const base64 = [0, 1, 2].map((pad) => Buffer.concat([Buffer.alloc(pad), bytes]).toString("base64").slice(pad === 0 ? 0 : 4, -4));
  return [
    secret,
    JSON.stringify(secret).slice(1, -1),
    JSON.stringify(JSON.stringify(secret)).slice(3, -3),
    encodeURIComponent(secret),
    new URLSearchParams({ p: secret }).toString().slice(2),
    ...base64,
  ];
}

export function filesIn(dir: string): string[] {
  return fs
    .readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((f) => f.isFile())
    .map((f) => path.join(f.parentPath, f.name));
}

/** Where `secret` is, and in which form: in `texts`, by what they are, and in the files of `dir`. */
export function findSecret(secret: string, texts: Record<string, string>, dir: string): string[] {
  const places: Array<[string, Buffer]> = [
    ...Object.entries(texts).map(([where, text]): [string, Buffer] => [where, Buffer.from(text)]),
    ...filesIn(dir).map((file): [string, Buffer] => [file, fs.readFileSync(file)]),
  ];
  return places.flatMap(([where, content]) => formsOf(secret).filter((form) => content.includes(form)).map((form) => `${where}: ${form}`));
}
