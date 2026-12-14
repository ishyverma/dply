import { text as readAll } from "node:stream/consumers";
import { isCancel, log, outro, password } from "@clack/prompts";
import { checkEnvName, listEnv, removeEnv, setEnv } from "../aws/env.js";
import { UserError } from "../errors.js";
import type { Scope } from "../scope.js";

const USAGE = "Use `dply env set NAME`, `dply env list` or `dply env remove NAME`.";

export async function env(scope: Scope, region: string, [action, name, ...extra]: string[]): Promise<void> {
  if (action === "list" && !name) {
    const vars = await listEnv(scope, region);
    log.info(vars.length ? vars.map((v) => v.name).join("\n") : "No variables yet.");
    return outro("Values are never shown.");
  }
  if (action === "set" && (name?.includes("=") || extra.length > 0)) {
    throw new UserError(
      "Don't put the value in the command.",
      "It would be saved in your shell history. Run `dply env set NAME` and enter it when asked.",
    );
  }
  if (!name || extra.length > 0 || (action !== "set" && action !== "remove")) {
    throw new UserError("That isn't a complete env command.", USAGE);
  }

  if (action === "remove") {
    const removed = await removeEnv(scope, region, [name]);
    if (removed.length === 0) throw new UserError(`There is no variable named ${name}.`, "Run `dply env list` to see them.");
    return outro(`Removed ${name}. Run \`dply deploy\` to update the app.`);
  }

  checkEnvName(name);
  let value: string;
  if (process.stdin.isTTY) {
    const typed = await password({ message: `Value for ${name}` });
    if (isCancel(typed)) return outro("Nothing was changed.");
    value = typed ?? "";
  } else {
    value = (await readAll(process.stdin)).replace(/\r?\n$/, "");
  }
  await setEnv(scope, region, name, value);
  outro(`Saved ${name}. Run \`dply deploy\` to use it.`);
}
