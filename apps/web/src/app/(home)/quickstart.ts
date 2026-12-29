// Also exercised through the package exports by the docs snippet check.
export const quickstart = {
  code: String.raw`import { createSandbox } from "@opencoredev/sandbox-sdk";
import { memory } from "@opencoredev/sandbox-sdk/memory";

await using box = await createSandbox(memory());

await box.files.write("hi.txt", "Hi");
const result = await box.run("cat hi.txt");
console.log(result.ok, result.stdout); // true "Hi"`,
  output: "true Hi",
};
