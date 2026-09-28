import { writeFile } from 'node:fs/promises';
import { extractSpiceFromTsc, inventoryTldDir, parseTld } from '../core/tina/tsc.js';

export interface TinaOptions {
  out?: string;
  json?: boolean;
  recursive?: boolean;
}

/** `spicehappy tina extract <file.tsc>` — pull PSpice text out of a TINA-TI schematic. */
export async function tinaExtract(file: string, opts: TinaOptions): Promise<void> {
  const { lines } = await extractSpiceFromTsc(file);
  if (opts.out) {
    const header = `* Extracted by SpiceHappy from ${file}\n* Interoperability use only — model copyright stays with the vendor.\n`;
    await writeFile(opts.out, header + lines.join('\n') + '\n', 'utf8');
    console.log(`wrote ${lines.length} lines to ${opts.out}`);
  } else if (opts.json) {
    console.log(JSON.stringify({ file, lines }, null, 2));
  } else {
    console.log(lines.join('\n'));
  }
}

/** `spicehappy tina inventory <dir>` — index .tld library descriptions. */
export async function tinaInventory(dir: string, opts: TinaOptions): Promise<void> {
  const entries = await inventoryTldDir(dir);
  if (opts.json) {
    console.log(JSON.stringify(entries, null, 2));
    return;
  }
  const encrypted = entries.filter((e) => e.encrypted).length;
  console.log(`${dir}: ${entries.length} library entries (${encrypted} with encrypted bodies)`);
  for (const e of entries.slice(0, 40)) {
    console.log(`  ${e.name.padEnd(20)} pins=${e.pins.length} ${e.category ? `[${e.category}]` : ''} ${e.encrypted ? '(encrypted)' : ''}`);
  }
  if (entries.length > 40) console.log(`  ... and ${entries.length - 40} more`);
}

export { parseTld };
