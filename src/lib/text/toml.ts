// The one importer of smol-toml: the one place copilot-env reads TOML text and says what a parsed
// table is, so what the repo accepts is its own decision, never whatever the parser's current
// release happens to do (1.8 rejected a leading BOM and gave tables Object.prototype; 1.9 skips
// the BOM and gives them a null prototype). test/lint/toml_imports.test.ts keeps every other site out.
import { parse, stringify, TomlError } from "smol-toml";
import { isRecord } from "./json.ts";

/** One leading U+FEFF is an editor's mark, not content; what follows is the parser's to judge. */
const LEADING_BOM = /^\ufeff/;

/** The parser's rejection as the position alone: smol-toml's own message quotes the source lines
 *  around the fault, and a config line can hold a credential, so the fault's numbers are all that
 *  is taken from it and nothing of it is kept. */
class TomlSyntaxError extends Error {
  readonly line: number;
  readonly column: number;

  constructor(fault: TomlError) {
    super(`invalid TOML at line ${fault.line}, column ${fault.column}`);
    this.name = "TomlSyntaxError";
    this.line = fault.line;
    this.column = fault.column;
  }
}

/** Drops the one BOM, then parses; an NBSP or a lone CR after it is the parser's to judge. */
export function parseToml(text: string): Record<string, unknown> {
  try {
    return parse(text.replace(LEADING_BOM, ""));
  } catch (e) {
    if (e instanceof TomlError) throw new TomlSyntaxError(e);
    throw e;
  }
}

/** A table as TOML text, typed as the tables this repository builds rather than as the parser's
 *  `any`. */
export function stringifyToml(table: Record<string, unknown>): string {
  return stringify(table);
}

/** A table is any object the parser built for one, whatever prototype it chose. The datetime scalar
 *  is the one object that is not a table: a Date subclass with no enumerable keys, so recursing into
 *  it spreads it to an empty table, and a key written onto it is gone once it prints as the datetime
 *  again. */
export function isTomlTable(value: unknown): value is Record<string, unknown> {
  return isRecord(value) && !(value instanceof Date);
}
