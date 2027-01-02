// What would drift silently: npm reads an npmrc through ini (npm/cli workspaces/config, ini.parse),
// so a `registry` value ends at an inline `;` or `#`, sheds a matching pair of quotes, and the last
// of two lines wins, while a scoped `@scope:registry` is another key. A hand-written line regex
// passed a review round here before ini replaced it (2027-01-02): it took the comment as part of
// the URL and the first line over the last.
import { npmrcRegistry } from "../../../src/lib/os/npm_config.ts";
import { expect, test } from "../../helpers/testing.ts";

/** Hand-written npmrc texts and the registry npm reads from each. */
const NPMRC_ROWS: Array<[string, string, string | null]> = [
  ["a bare line", "registry=https://npmrc.example.com/\n", "https://npmrc.example.com/"],
  [
    "spaces, quotes, and CRLF",
    'registry = "https://npmrc.example.com/"\r\n',
    "https://npmrc.example.com/",
  ],
  [
    "an inline comment",
    "registry=https://mirror.example.com/ # the office feed\n",
    "https://mirror.example.com/",
  ],
  [
    "the last of two lines",
    "registry=https://first.example.com/\nregistry=https://last.example.com/\n",
    "https://last.example.com/",
  ],
  ["a scoped registry alone", "@scope:registry=https://scoped.example.com/\n", null],
  ["a commented-out line", "; registry=https://commented.example.com/\n", null],
  ["an empty value", "registry=\n", null],
  ["no registry key", "//npm.example.com/:_authToken=abc\nfund=false\n", null],
];

test("npmrcRegistry reads the registry key as npm's ini reader does: an inline comment and quotes dropped, the last of two lines, a scoped or commented line not it", () => {
  for (const [name, text, expected] of NPMRC_ROWS) {
    expect(npmrcRegistry(text), name).toBe(expected);
  }
});
