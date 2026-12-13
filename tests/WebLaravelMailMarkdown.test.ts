import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { buildNative } from "./helpers/webPackages";

const skip =
  process.platform !== "linux" ||
  spawnSync("clang", ["--version"], { timeout: 10_000 }).status !== 0;

// Laravel's Markdown mail. A view of <x-mail::message>, button, panel and
// table components (with a subcopy slot) renders:
// - its HTML part through Laravel 13's HTML components, parsing slots as
//   CommonMark with raw HTML and inlining the default theme's CSS by
//   CssToInlineStyles' rules (specificity order, !important, :not,
//   :last-of-type, the element's own style last);
// - its text part through the text components, with entities decoded and
//   a vendor/mail/text/button override.
// A mail.custom theme replaces the default stylesheet, build() fills a
// MailMessage, and plain views get Markdown::parse, Str::markdown, date(),
// string helpers, app()->getLocale(), config() and __() without a
// translator. A view runs @php/<?php assignments, echo, match and array
// access, and a notifier renders notifications::email (and a custom
// markdown view) through MailMarkdown.forNotifications.
const source = String.raw`import [Views] from "bpl-laravel/view";
import [MailMarkdown] from "bpl-laravel/mail_markdown";
import [MailMessage] from "bpl-laravel/mail";
import [Config] from "bpl-laravel/config";
import [Mailer] from "bpl-laravel/mail";
import [Notifiable], [Notification], [Notifier] from "bpl-laravel/notifications";
import [String] from "std/string.bpl";
import [Array] from "std/array.bpl";
import printf from "std/c.bpl";

struct Shipped {
    order: int,
    name: string,
    url: string,
}

struct Helpers {
    body: string,
}

struct Php {
    level: string,
    names: Array<String>,
}

frame fixedClock() ret long {
    return 1796870400;
}

frame main(_argc: int, argv: *string) ret int {
    local config: Config = Config.new();
    local configOwner: *Config = &config;
    defer configOwner.destroy();
    config.setString("app.name", "Laravel");
    config.setString("app.url", "https://shop.test");
    config.setString("app.env", "testing");
    config.bind();
    local views: Views = Views.new(argv[1]);
    local viewsOwner: *Views = &views;
    defer viewsOwner.destroy();
    views.clock = fixedClock;
    local markdown: MailMarkdown = MailMarkdown.new(&views);
    local markdownOwner: *MailMarkdown = &markdown;
    defer markdownOwner.destroy();
    local data: Shipped = Shipped { order: 1042, name: "Taylor <T&O>", url: "https://shop.test/orders/1042" };
    try {
        local html: String = markdown.render<Shipped>("emails.orders.shipped", &data);
        printf("=== HTML\n%s", html.data);
        html.destroy();
        local text: String = markdown.renderText<Shipped>("emails.orders.shipped", &data);
        printf("=== TEXT\n%s", text.data);
        text.destroy();
        markdown.theme("custom");
        local themed: String = markdown.render<Shipped>("emails.orders.shipped", &data);
        printf("=== THEMED\n%s", themed.data);
        themed.destroy();
        local message: MailMessage = MailMessage.new();
        markdown.build<Shipped>(&message, "emails.orders.shipped", &data);
        message.destroy();
        local helpers: Helpers = Helpers { body: "Some *markdown* with <span class=\"x\">html</span>.\n\n| a |\n|---|\n| 1 |\n" };
        local page: String = views.render<Helpers>("helpers", &helpers);
        printf("=== HELPERS\n%s", page.data);
        page.destroy();
        local names: Array<String> = Array<String>.new(2);
        names.push(String.new("ann"));
        names.push(String.new("bob"));
        local php: Php = Php { level: "error", names: names };
        local phpPage: String = views.render<Php>("php", &php);
        printf("=== PHP\n%s", phpPage.data);
        phpPage.destroy();
        php.level = "other";
        local phpOther: String = views.render<Php>("php", &php);
        printf("%s", phpOther.data);
        phpOther.destroy();
        names.getRef(0).destroy();
        names.getRef(1).destroy();
        names.destroy();
        markdown.theme("default");
        local mailer: Mailer = Mailer.array();
        local mailerOwner: *Mailer = &mailer;
        defer mailerOwner.destroy();
        mailer.alwaysFrom("hello@example.com", "Laravel");
        local notifier: Notifier = Notifier.new(&mailer, nullptr);
        local notifierOwner: *Notifier = &notifier;
        defer notifierOwner.destroy();
        markdown.forNotifications(&notifier);
        local user: Notifiable = Notifiable.route("ann@example.com", "Ann");
        local userOwner: *Notifiable = &user;
        defer userOwner.destroy();
        local paid: Notification = Notification.new("App\\Notifications\\InvoicePaid");
        local paidOwner: *Notification = &paid;
        defer paidOwner.destroy();
        paid.via("mail").success().line("Your invoice\n   was paid.").action("View Invoice", "https://shop.test/invoices/1").line("Thank you <3");
        local plain: Notification = Notification.new("Plain");
        local plainOwner: *Notification = &plain;
        defer plainOwner.destroy();
        plain.via("mail").error().greeting("Hey").salutation("Bye").action("Call us", "tel:+123");
        local notice: Notification = Notification.new("Notice");
        local noticeOwner: *Notification = &notice;
        defer noticeOwner.destroy();
        notice.via("mail").markdown("emails.notice").line("First").line("Second");
        local themedNotice: Notification = Notification.new("Themed");
        local themedOwner: *Notification = &themedNotice;
        defer themedOwner.destroy();
        themedNotice.via("mail").theme("custom").line("Styled");
        local first: String = notifier.send(&user, &paid);
        first.destroy();
        local second: String = notifier.send(&user, &plain);
        second.destroy();
        local third: String = notifier.send(&user, &notice);
        third.destroy();
        printf("=== NOTIFY TEXT\n%s", mailer.sent().get(0).getText());
        printf("=== NOTIFY HTML\n%s", mailer.sent().get(0).getHtml());
        printf("=== NOTIFY PLAIN\n%s", mailer.sent().get(1).getText());
        printf("=== NOTIFY VIEW\n%s=== END\n", mailer.sent().get(2).getText());
        local fourth: String = notifier.send(&user, &themedNotice);
        fourth.destroy();
        printf("=== NOTIFY THEME\n%s\n=== AFTER %s\n", mailer.sent().get(3).getHtml(), markdown.getTheme());
    } catch (message: string) {
        printf("error: %s (%s)\n", message, views.lastError.data);
        return 1;
    }
    return 0;
}
`;

const views: Record<string, string> = {
  "emails/orders/shipped.blade.html": String.raw`<x-mail::message>
# Order Shipped

Your order **#{{ $order }}** has shipped to {{ $name }}.

<x-mail::button :url="$url" color="success">
View Order
</x-mail::button>

<x-mail::panel>
Delivery is expected within *3 days*.
</x-mail::panel>

<x-mail::table>
| Item | Qty |
|:-----|----:|
| Book | 2 |
</x-mail::table>

Thanks,<br>
{{ config('app.name') }}

<x-slot:subcopy>
Trouble clicking? Use [this link]({{ $url }}).
</x-slot:subcopy>
</x-mail::message>
`,
  "helpers.blade.html": String.raw`{!! Illuminate\Mail\Markdown::parse($body) !!}
{!! Str::markdown('~~gone~~ <b>kept</b>') !!}
{{ date('D, d M Y H:i:s', 86400 * 365) }} | {{ date('Y') }}
{{ strtoupper('abc') }} {{ ucfirst('word') }} {{ trim('  x  ') }}|{{ strip_tags('<p>a <b>b</b></p>') }}
{{ str_replace('_', '-', app()->getLocale()) }} {{ app()->environment() }} {{ config('app.name') }} {{ config('missing.key', 'fallback') }}
{{ __('All rights reserved.') }}
`,
  "php.blade.html": String.raw`@php($count = count($names))
@php
    // PHP's match picks the first identical arm.
    $color = match ($level) {
        'success', 'error' => $level,
        default => 'primary',
    };
    $label = 'L';
    $label .= '-' . $names[1];
@endphp
<?php $total = 2; $total *= 3; $missing ??= 'set'; ?>
{{ $color }} {{ $label }} {{ $count }} {{ $names[0] }} {{ $names[5] ?? 'none' }} <?= $total ?> {{ $missing }}
{{ __('Hello :name, :NAME', ['name' => $names[0]]) }}
<?php echo $label, '!'; /* echo writes unescaped */ ?>
`,
  "emails/notice.blade.html": String.raw`<x-mail::message>
Notice: {{ $introLines[0] }} + {{ count($introLines) }} ({{ $level }})
</x-mail::message>
`,
  "mail/custom.blade.html": String.raw`/* A custom theme: resources/views/mail/custom */
h1 { color: #b91c1c; font-size: 24px; }
.button-success { background-color: #000000 !important; }
a.button { color: #fefefe; }
`,
  "vendor/mail/text/button.blade.html": String.raw`{{ $slot }} -> {{ $url }}
`,
};

const expectedHtml =
  '<!DOCTYPE html PUBLIC "-//W3C//DTD XHTML 1.0 Transitional//EN" "http://www.w3.org/TR/xhtml1/DTD/xhtml1-transitional.dtd">\n<html xmlns="http://www.w3.org/1999/xhtml" lang="en">\n<head>\n<title>Laravel</title>\n<meta name="viewport" content="width=device-width, initial-scale=1.0" />\n<meta http-equiv="Content-Type" content="text/html; charset=UTF-8" />\n<meta name="color-scheme" content="light">\n<meta name="supported-color-schemes" content="light">\n<style>\n@media only screen and (max-width: 600px) {\n.inner-body {\nwidth: 100% !important;\n}\n\n.footer {\nwidth: 100% !important;\n}\n}\n\n@media only screen and (max-width: 500px) {\n.button {\nwidth: 100% !important;\n}\n}\n</style>\n\n</head>\n<body style=\u2026>\n\n<table class="wrapper" width="100%" cellpadding="0" cellspacing="0" role="presentation" style=\u2026>\n<tr>\n<td align="center" style=\u2026>\n<table class="content" width="100%" cellpadding="0" cellspacing="0" role="presentation" style=\u2026>\n<tr>\n<td class="header" style=\u2026>\n<a href="https://shop.test" style=\u2026>\n<img src="https://laravel.com/img/notification-logo-v2.1.png" class="logo" alt="Laravel Logo" style=\u2026>\n</a>\n</td>\n</tr>\n\n<!-- Email Body -->\n<tr>\n<td class="body" width="100%" cellpadding="0" cellspacing="0" style=\u2026>\n<table class="inner-body" align="center" width="570" cellpadding="0" cellspacing="0" role="presentation" style=\u2026>\n<!-- Body content -->\n<tr>\n<td class="content-cell" style=\u2026>\n<h1 style=\u2026>Order Shipped</h1>\n<p style=\u2026>Your order <strong style=\u2026>#1042</strong> has shipped to Taylor &lt;T&amp;O&gt;.</p>\n<table class="action" align="center" width="100%" cellpadding="0" cellspacing="0" role="presentation" style=\u2026>\n<tr>\n<td align="center" style=\u2026>\n<table width="100%" border="0" cellpadding="0" cellspacing="0" role="presentation" style=\u2026>\n<tr>\n<td align="center" style=\u2026>\n<table border="0" cellpadding="0" cellspacing="0" role="presentation" style=\u2026>\n<tr>\n<td style=\u2026>\n<a href="https://shop.test/orders/1042" class="button button-success" target="_blank" rel="noopener" style=\u2026>View Order</a>\n</td>\n</tr>\n</table>\n</td>\n</tr>\n</table>\n</td>\n</tr>\n</table>\n<table class="panel" width="100%" cellpadding="0" cellspacing="0" role="presentation" style=\u2026>\n<tr>\n<td class="panel-content" style=\u2026>\n<table width="100%" cellpadding="0" cellspacing="0" role="presentation" style=\u2026>\n<tr>\n<td class="panel-item" style=\u2026>\n<p style=\u2026>Delivery is expected within <em style=\u2026>3 days</em>.</p>\n</td>\n</tr>\n</table>\n</td>\n</tr>\n</table>\n<div class="table" style=\u2026>\n<table style=\u2026>\n<thead style=\u2026>\n<tr>\n<th align="left" style=\u2026>Item</th>\n<th align="right" style=\u2026>Qty</th>\n</tr>\n</thead>\n<tbody style=\u2026>\n<tr>\n<td align="left" style=\u2026>Book</td>\n<td align="right" style=\u2026>2</td>\n</tr>\n</tbody>\n</table>\n</div>\n<p style=\u2026>Thanks,<br>\nLaravel</p>\n\n\n<table class="subcopy" width="100%" cellpadding="0" cellspacing="0" role="presentation" style=\u2026>\n<tr>\n<td style=\u2026>\n<p style=\u2026>Trouble clicking? Use <a href="https://shop.test/orders/1042" style=\u2026>this link</a>.</p>\n\n</td>\n</tr>\n</table>\n</td>\n</tr>\n</table>\n</td>\n</tr>\n\n<tr>\n<td style=\u2026>\n<table class="footer" align="center" width="570" cellpadding="0" cellspacing="0" role="presentation" style=\u2026>\n<tr>\n<td class="content-cell" align="center" style=\u2026>\n<p style=\u2026>\u00a9 2026 Laravel. All rights reserved.</p>\n\n</td>\n</tr>\n</table>\n</td>\n</tr>\n</table>\n</td>\n</tr>\n</table>\n</body>\n</html>\n';

const expectedStyles = [
  '<a href="https://shop.test/orders/1042" class="button button-success" target="_blank" rel="noopener" style="box-sizing: border-box; font-family: -apple-system, BlinkMacSystemFont, \'Segoe UI\', Roboto, Helvetica, Arial, sans-serif, \'Apple Color Emoji\', \'Segoe UI Emoji\', \'Segoe UI Symbol\'; position: relative; -webkit-text-size-adjust: none; border-radius: 4px; color: #fff; display: inline-block; overflow: hidden; text-decoration: none; background-color: #16a34a; border-bottom: 8px solid #16a34a; border-left: 18px solid #16a34a; border-right: 18px solid #16a34a; border-top: 8px solid #16a34a; word-break: break-all;">',
  "<p style=\"box-sizing: border-box; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif, 'Apple Color Emoji', 'Segoe UI Emoji', 'Segoe UI Symbol'; position: relative; font-size: 16px; line-height: 1.5em; margin-top: 0; text-align: left; color: #52525b; margin-bottom: 0; padding-bottom: 0;\">Delivery",
  "<p style=\"box-sizing: border-box; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif, 'Apple Color Emoji', 'Segoe UI Emoji', 'Segoe UI Symbol'; position: relative; line-height: 1.5em; margin-top: 0; color: #a1a1aa; font-size: 12px; text-align: center;\">\u00a9",
  "<th align=\"left\" style=\"box-sizing: border-box; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif, 'Apple Color Emoji', 'Segoe UI Emoji', 'Segoe UI Symbol'; position: relative; border-bottom: 1px solid #e4e4e7; margin: 0; padding-bottom: 8px;\">",
  "<body style=\"box-sizing: border-box; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif, 'Apple Color Emoji', 'Segoe UI Emoji', 'Segoe UI Symbol'; position: relative; -webkit-text-size-adjust: none; background-color: #ffffff; color: #52525b; height: 100%; line-height: 1.4; margin: 0; padding: 0; width: 100% !important;\">",
  '<td class="body" width="100%" cellpadding="0" cellspacing="0" style="box-sizing: border-box; font-family: -apple-system, BlinkMacSystemFont, \'Segoe UI\', Roboto, Helvetica, Arial, sans-serif, \'Apple Color Emoji\', \'Segoe UI Emoji\', \'Segoe UI Symbol\'; position: relative; -premailer-cellpadding: 0; -premailer-cellspacing: 0; -premailer-width: 100%; background-color: #fafafa; border-bottom: 1px solid #fafafa; border-top: 1px solid #fafafa; margin: 0; padding: 0; width: 100%; border: hidden !important;">',
  "<a href=\"https://shop.test\" style=\"box-sizing: border-box; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif, 'Apple Color Emoji', 'Segoe UI Emoji', 'Segoe UI Symbol'; position: relative; color: #18181b; font-size: 19px; font-weight: bold; text-decoration: none; display: inline-block;\">",
];

const expectedText =
  "Laravel: https://shop.test\n\n# Order Shipped\n\nYour order **#1042** has shipped to Taylor <T&O>.\n\nView Order -> https://shop.test/orders/1042\n\nDelivery is expected within *3 days*.\n\n| Item | Qty |\n|:-----|----:|\n| Book | 2 |\n\nThanks,\nLaravel\n\nTrouble clicking? Use [this link](https://shop.test/orders/1042).\n\n\u00a9 2026 Laravel. All rights reserved.\n";

const expectedThemed = [
  '<h1 style="color: #b91c1c; font-size: 24px;">',
  '<a href="https://shop.test/orders/1042" class="button button-success" target="_blank" rel="noopener" style="background-color: #000000 !important; color: #fefefe;">',
];

const expectedPhp =
  "error L-bob 2 ann none 6 set\nHello ann, ANN\nL-bob!primary L-bob 2 ann none 6 set\nHello ann, ANN\nL-bob!";

const expectedNotifyText =
  'Laravel: https://shop.test\n\n# Hello!\n\nYour invoice was paid.\n\nView Invoice -> https://shop.test/invoices/1\n\nThank you <3\n\nRegards,\nLaravel\n\nIf you\'re having trouble clicking the "View Invoice" button, copy and paste the URL below\ninto your web browser: [https://shop.test/invoices/1](https://shop.test/invoices/1)\n\n\u00a9 2026 Laravel. All rights reserved.\n';

const expectedNotifyHtml = [
  '<h1 style=\u2026>Hello!</h1>\n<p style=\u2026>Your invoice was paid.</p>\n<table class="action"',
  '<a href="https://shop.test/invoices/1" class="button button-success" target="_blank" rel="noopener" style=\u2026>View Invoice</a>',
  "<p style=\u2026>Thank you &lt;3</p>\n<p style=\u2026>Regards,<br>\nLaravel</p>",
  '<p style=\u2026>If you\'re having trouble clicking the &quot;View Invoice&quot; button, copy and paste the URL below\ninto your web browser: <span class="break-all" style=\u2026><a href="https://shop.test/invoices/1" style=\u2026>https://shop.test/invoices/1</a></span></p>',
];

const expectedNotifyPlain =
  'Laravel: https://shop.test\n\n# Hey\n\nCall us -> tel:+123\n\nBye\n\nIf you\'re having trouble clicking the "Call us" button, copy and paste the URL below\ninto your web browser: [+123](tel:+123)\n\n\u00a9 2026 Laravel. All rights reserved.\n';

const expectedNotifyView =
  "Laravel: https://shop.test\n\nNotice: First + 2 (info)\n\n\u00a9 2026 Laravel. All rights reserved.\n";

const expectedHelpers =
  '<p>Some <em>markdown</em> with <span class="x">html</span>.</p>\n<table>\n<thead>\n<tr>\n<th>a</th>\n</tr>\n</thead>\n<tbody>\n<tr>\n<td>1</td>\n</tr>\n</tbody>\n</table>\n\n<p><del>gone</del> <b>kept</b></p>\n\nFri, 01 Jan 1971 00:00:00 | 2026\nABC Word x|a b\nen testing Laravel fallback\nAll rights reserved.\n';

test.skipIf(skip)(
  "bpl-laravel mail_markdown: Markdown mail with components, themes and inlined CSS",
  () => {
    const dir = mkdtempSync(join(tmpdir(), "bpl-laravel-mail-markdown-"));
    try {
      const exe = buildNative(source, dir, [
        "--clang-flag=-l:libsqlite3.so.0",
        "--clang-flag=-fsanitize=address",
      ]);
      const root = join(dir, "views");
      for (const [name, text] of Object.entries(views)) {
        mkdirSync(dirname(join(root, name)), { recursive: true });
        writeFileSync(join(root, name), text);
      }
      const result = spawnSync(exe, [root], {
        cwd: dir,
        encoding: "utf8",
        timeout: 60_000,
        env: {
          PATH: process.env.PATH ?? "/usr/bin:/bin",
          ASAN_OPTIONS: "detect_leaks=1",
        },
      });
      expect(result.stderr).toBe("");
      expect(result.status).toBe(0);
      // The footers and date('Y') print the current year; the expected
      // text was written in 2026.
      const year = new Date().getUTCFullYear();
      const out = result.stdout
        .replaceAll(`\u00a9 ${year} Laravel`, "\u00a9 2026 Laravel")
        .replace(`| ${year}\n`, "| 2026\n");
      const html = out.split("=== HTML\n")[1]!.split("=== TEXT\n")[0]!;
      const text = out.split("=== TEXT\n")[1]!.split("=== THEMED\n")[0]!;
      const themed = out.split("=== THEMED\n")[1]!.split("=== HELPERS\n")[0]!;
      const helpers = out.split("=== HELPERS\n")[1]!.split("=== PHP\n")[0]!;
      const section = (name: string, next: string) =>
        out.split("=== " + name + "\n")[1]!.split("=== " + next + "\n")[0]!;
      expect(section("PHP", "NOTIFY TEXT")).toBe(expectedPhp);
      expect(section("NOTIFY TEXT", "NOTIFY HTML")).toBe(expectedNotifyText);
      const notifyHtml = section("NOTIFY HTML", "NOTIFY PLAIN").replace(
        / style="[^"]*"/g,
        " style=…",
      );
      for (const fragment of expectedNotifyHtml) {
        expect(notifyHtml).toContain(fragment);
      }
      expect(section("NOTIFY PLAIN", "NOTIFY VIEW")).toBe(expectedNotifyPlain);
      expect(section("NOTIFY VIEW", "END")).toBe(expectedNotifyView);
      // MailMessage::theme renders that notification with mail.custom and
      // leaves the renderer's theme as it was.
      const notifyTheme = section("NOTIFY THEME", "AFTER default");
      expect(notifyTheme).toContain("#b91c1c");
      expect(notifyTheme).not.toContain("box-shadow");
      expect(section("NOTIFY HTML", "NOTIFY PLAIN")).toContain("box-shadow");
      expect(html.replace(/ style="[^"]*"/g, " style=…")).toBe(expectedHtml);
      for (const fragment of expectedStyles) {
        expect(html).toContain(fragment);
      }
      expect(text).toBe(expectedText);
      for (const fragment of expectedThemed) {
        expect(themed).toContain(fragment);
      }
      expect(helpers).toBe(expectedHelpers);
    } finally {
      rmSync(dir, { force: true, recursive: true });
    }
  },
  240_000,
);
