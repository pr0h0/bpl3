import { test } from "bun:test";
import { expectCorrectnessSuite } from "./helpers/compilerCorrectness";

test("StringUtils search rejects invalid offsets and handles empty searches", () => {
  expectCorrectnessSuite([
    {
      name: "string-utils-search-bounds",
      validateLlvm: true,
      source: `
      import [StringUtils] from "std/string_utils.bpl";
      frame main() ret int {
        # The prefix is in the same literal allocation, so the old negative
        # search is reproducible without reading outside that allocation.
        local backing: string = "xyabc";
        if (StringUtils.findString(backing + 2, "xy", -2) != -1) { return 1; }
        if (StringUtils.findString("abc", "", 4) != -1) { return 2; }
        if (StringUtils.findString("abc", "", 2147483647) != -1) { return 3; }
        if (StringUtils.findString("abc", "", 3) != 3) { return 4; }
        if (StringUtils.findString("", "", 0) != 0) { return 5; }
        if (StringUtils.findString("abcabc", "abc", 1) != 3) { return 6; }
        if (StringUtils.findString("abc", "abcd", 0) != -1) { return 7; }
        if (StringUtils.findString(nullptr, "a", 0) != -1) { return 8; }
        if (StringUtils.findString("abc", nullptr, 0) != -1) { return 9; }
        return 0;
      }`,
      expectedStdout: "",
    },
  ]);
}, 60000);

test("StringUtils.matchesWildcard follows Str::is", () => {
  expectCorrectnessSuite([
    {
      name: "string-utils-wildcard",
      validateLlvm: true,
      source: `
      import [StringUtils] from "std/string_utils.bpl";
      frame main() ret int {
        if (!StringUtils.matchesWildcard("admin.*", "admin.users.index")) { return 1; }
        if (StringUtils.matchesWildcard("admin.*", "api.users")) { return 2; }
        if (!StringUtils.matchesWildcard("*", "")) { return 3; }
        if (!StringUtils.matchesWildcard("", "")) { return 4; }
        if (StringUtils.matchesWildcard("", "x")) { return 5; }
        if (!StringUtils.matchesWildcard("a*b*c", "aXXbYYbc")) { return 6; }
        if (StringUtils.matchesWildcard("a*b*c", "aXXbYYb")) { return 7; }
        if (!StringUtils.matchesWildcard("**x**", "x")) { return 8; }
        if (StringUtils.matchesWildcard("abc", "abcd")) { return 9; }
        if (StringUtils.matchesWildcard(nullptr, "a") || StringUtils.matchesWildcard("a", nullptr)) { return 10; }
        if (!StringUtils.matchesWildcard("https://*.example.com/*", "https://api.example.com/v1")) { return 11; }
        return 0;
      }`,
      expectedStdout: "",
    },
  ]);
}, 60000);
