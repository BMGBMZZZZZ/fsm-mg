// Cross-check the fsm-mg JSON Schemas with Ajv (what a front end would use).
// Usage: npm install --prefix tools/contract && node tools/contract/ajv_check.mjs
// Every fixture in tests/fixtures/contract.json must be accepted / rejected exactly as its `valid` says,
// i.e. the same verdict as fsm_mg.schema (checked by tests/test_m6.py).
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import Ajv2020 from "ajv/dist/2020.js";

const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
// strict: false -> annotation keywords x-unit, x-group, x-cross-field are ignored, as in fsm_mg.schema
const ajv = new Ajv2020({ strict: false, allErrors: true });
const validators = {};
for (const name of ["case", "template", "batch"]) {
  const schema = JSON.parse(readFileSync(join(root, "fsm_mg", "schemas", `${name}.schema.json`), "utf8"));
  validators[name] = ajv.compile(schema);
}
const { fixtures } = JSON.parse(readFileSync(join(root, "tests", "fixtures", "contract.json"), "utf8"));
let bad = 0;
for (const f of fixtures) {
  const ok = validators[f.schema](f.data);
  if (ok !== f.valid) {
    bad += 1;
    console.log(`MISMATCH ${f.schema} "${f.name}": ajv=${ok} expected=${f.valid}`,
                JSON.stringify(validators[f.schema].errors?.slice(0, 3)));
  }
}
console.log(`${fixtures.length} fixtures, ${bad} mismatches`);
process.exit(bad ? 1 : 0);
