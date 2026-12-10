import [Option] from "std/option.bpl";
import [String] from "std/string.bpl";

export [TestSessions];
export [TestRequests];

# The session store operations HTTP tests use (SessionStore.forTesting()),
# kept apart so test programs without sessions do not link SQLite. `seed`
# stores a value in the session a cookie token names; `peek` reads one
# without consuming flash data and returns an owned copy.
struct TestSessions {
    cookie: string,
    seed: Lambda<void>(string, string, string),
    peek: Lambda<Option<String>>(string, string),
}

# Requests a TestClient is sending, so middleware can tell they run under
# HTTP tests, as Laravel's runningInConsole() && runningUnitTests() does.
global TEST_REQUESTS_ACTIVE: int = 0;

struct TestRequests {
    frame begin() {
        TEST_REQUESTS_ACTIVE = TEST_REQUESTS_ACTIVE + 1;
    }

    frame end() {
        TEST_REQUESTS_ACTIVE = TEST_REQUESTS_ACTIVE - 1;
    }

    frame active() ret bool {
        return TEST_REQUESTS_ACTIVE > 0;
    }
}
