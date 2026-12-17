// Writes dply.schema.json at the top of the repository, from the rules in src/config.ts.
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { jsonSchema } from "../src/config.js";

writeFileSync(join(import.meta.dirname, "../../../dply.schema.json"), `${JSON.stringify(jsonSchema(), null, 2)}\n`);
