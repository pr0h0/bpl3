import [Option] from "std/option.bpl";
import [String] from "std/string.bpl";

export [TestSessions];

# The session store operations HTTP tests use (SessionStore.forTesting()),
# kept apart so test programs without sessions do not link SQLite. `seed`
# stores a value in the session a cookie token names; `peek` reads one
# without consuming flash data and returns an owned copy.
struct TestSessions {
    cookie: string,
    seed: Lambda<void>(string, string, string),
    peek: Lambda<Option<String>>(string, string),
}
