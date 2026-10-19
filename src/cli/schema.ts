import { SCHEMA_NAMES, getSchema, type SchemaName } from '../core/sim/schema.js';

export interface SchemaCliOptions {
  json?: boolean;
}

/** Print the machine-readable schema for a contract name (or list available names). */
export function schemaCommand(name: string | undefined): void {
  if (!name) {
    console.log(`available schemas: ${SCHEMA_NAMES.join(', ')}`);
    return;
  }
  if (!SCHEMA_NAMES.includes(name as SchemaName)) {
    throw new Error(`unknown schema '${name}'; available: ${SCHEMA_NAMES.join(', ')}`);
  }
  console.log(JSON.stringify(getSchema(name as SchemaName), null, 2));
}
