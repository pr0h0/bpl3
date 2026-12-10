# Laravel's Markdown mail (Illuminate\Mail\Markdown). A Blade view built
# from the mail::message, mail::button, mail::panel, mail::table and
# mail::subcopy components renders twice:
#
# - The HTML part uses the HTML components, parses each slot as Markdown
#   (raw HTML allowed) and inlines the theme's CSS.
# - The text part uses the text components and decodes entities.
#
# The components and the default theme are Laravel 13's, registered as
# package views. resources/views/vendor/mail/{html,text}/<name>.blade.html
# overrides one, as `php artisan vendor:publish --tag=laravel-mail` does.

import [Views] from "./view.bpl";
import [MailMessage] from "./mail.bpl";
import [Notification], [Notifier] from "./notifications.bpl";
import [Array] from "std/array.bpl";
import [CssInliner] from "bpl-css-inliner";
import [Markdown], [MarkdownOptions] from "bpl-markdown";
import [String] from "std/string.bpl";
import [StringBuilder] from "std/string_builder.bpl";
import strlen, strncmp from "std/c.bpl";

export [MailMarkdown];

# The component and theme views, as Laravel ships them.
frame mailMarkdownTemplates(views: *Views) {
    views.addTemplate("__mail.html.button", "@props([\n    'url',\n    'color' => 'primary',\n    'align' => 'center',\n])\n<table class=\"action\" align=\"{{ $align }}\" width=\"100%\" cellpadding=\"0\" cellspacing=\"0\" role=\"presentation\">\n<tr>\n<td align=\"{{ $align }}\">\n<table width=\"100%\" border=\"0\" cellpadding=\"0\" cellspacing=\"0\" role=\"presentation\">\n<tr>\n<td align=\"{{ $align }}\">\n<table border=\"0\" cellpadding=\"0\" cellspacing=\"0\" role=\"presentation\">\n<tr>\n<td>\n<a href=\"{{ $url }}\" class=\"button button-{{ $color }}\" target=\"_blank\" rel=\"noopener\">{!! $slot !!}</a>\n</td>\n</tr>\n</table>\n</td>\n</tr>\n</table>\n</td>\n</tr>\n</table>\n");
    views.addTemplate("__mail.html.footer", "<tr>\n<td>\n<table class=\"footer\" align=\"center\" width=\"570\" cellpadding=\"0\" cellspacing=\"0\" role=\"presentation\">\n<tr>\n<td class=\"content-cell\" align=\"center\">\n{{ Illuminate\\Mail\\Markdown::parse($slot) }}\n</td>\n</tr>\n</table>\n</td>\n</tr>\n");
    views.addTemplate("__mail.html.header", "@props(['url'])\n<tr>\n<td class=\"header\">\n<a href=\"{{ $url }}\" style=\"display: inline-block;\">\n@if (trim($slot) === 'Laravel')\n<img src=\"https://laravel.com/img/notification-logo-v2.1.png\" class=\"logo\" alt=\"Laravel Logo\">\n@else\n{!! $slot !!}\n@endif\n</a>\n</td>\n</tr>\n");
    views.addTemplate("__mail.html.layout", "<!DOCTYPE html PUBLIC \"-//W3C//DTD XHTML 1.0 Transitional//EN\" \"http://www.w3.org/TR/xhtml1/DTD/xhtml1-transitional.dtd\">\n<html xmlns=\"http://www.w3.org/1999/xhtml\" lang=\"{{ str_replace('_', '-', app()->getLocale()) }}\">\n<head>\n<title>{{ config('app.name') }}</title>\n<meta name=\"viewport\" content=\"width=device-width, initial-scale=1.0\" />\n<meta http-equiv=\"Content-Type\" content=\"text/html; charset=UTF-8\" />\n<meta name=\"color-scheme\" content=\"light\">\n<meta name=\"supported-color-schemes\" content=\"light\">\n<style>\n@media only screen and (max-width: 600px) {\n.inner-body {\nwidth: 100% !important;\n}\n\n.footer {\nwidth: 100% !important;\n}\n}\n\n@media only screen and (max-width: 500px) {\n.button {\nwidth: 100% !important;\n}\n}\n</style>\n{!! $head ?? '' !!}\n</head>\n<body>\n\n<table class=\"wrapper\" width=\"100%\" cellpadding=\"0\" cellspacing=\"0\" role=\"presentation\">\n<tr>\n<td align=\"center\">\n<table class=\"content\" width=\"100%\" cellpadding=\"0\" cellspacing=\"0\" role=\"presentation\">\n{!! $header ?? '' !!}\n\n<!-- Email Body -->\n<tr>\n<td class=\"body\" width=\"100%\" cellpadding=\"0\" cellspacing=\"0\" style=\"border: hidden !important;\">\n<table class=\"inner-body\" align=\"center\" width=\"570\" cellpadding=\"0\" cellspacing=\"0\" role=\"presentation\">\n<!-- Body content -->\n<tr>\n<td class=\"content-cell\">\n{!! Illuminate\\Mail\\Markdown::parse($slot) !!}\n\n{!! $subcopy ?? '' !!}\n</td>\n</tr>\n</table>\n</td>\n</tr>\n\n{!! $footer ?? '' !!}\n</table>\n</td>\n</tr>\n</table>\n</body>\n</html>\n");
    views.addTemplate("__mail.html.message", "<x-mail::layout>\n{{-- Header --}}\n<x-slot:header>\n<x-mail::header :url=\"config('app.url')\">\n{{ config('app.name') }}\n</x-mail::header>\n</x-slot:header>\n\n{{-- Body --}}\n{!! $slot !!}\n\n{{-- Subcopy --}}\n@isset($subcopy)\n<x-slot:subcopy>\n<x-mail::subcopy>\n{!! $subcopy !!}\n</x-mail::subcopy>\n</x-slot:subcopy>\n@endisset\n\n{{-- Footer --}}\n<x-slot:footer>\n<x-mail::footer>\n© {{ date('Y') }} {{ config('app.name') }}. {{ __('All rights reserved.') }}\n</x-mail::footer>\n</x-slot:footer>\n</x-mail::layout>\n");
    views.addTemplate("__mail.html.panel", "<table class=\"panel\" width=\"100%\" cellpadding=\"0\" cellspacing=\"0\" role=\"presentation\">\n<tr>\n<td class=\"panel-content\">\n<table width=\"100%\" cellpadding=\"0\" cellspacing=\"0\" role=\"presentation\">\n<tr>\n<td class=\"panel-item\">\n{{ Illuminate\\Mail\\Markdown::parse($slot) }}\n</td>\n</tr>\n</table>\n</td>\n</tr>\n</table>\n\n");
    views.addTemplate("__mail.html.subcopy", "<table class=\"subcopy\" width=\"100%\" cellpadding=\"0\" cellspacing=\"0\" role=\"presentation\">\n<tr>\n<td>\n{{ Illuminate\\Mail\\Markdown::parse($slot) }}\n</td>\n</tr>\n</table>\n");
    views.addTemplate("__mail.html.table", "<div class=\"table\">\n{{ Illuminate\\Mail\\Markdown::parse($slot) }}\n</div>\n");
    views.addTemplate("__mail.text.button", "{{ $slot }}: {{ $url }}\n");
    views.addTemplate("__mail.text.footer", "{{ $slot }}\n");
    views.addTemplate("__mail.text.header", "{{ $slot }}: {{ $url }}\n");
    views.addTemplate("__mail.text.layout", "{!! strip_tags($header ?? '') !!}\n\n{!! strip_tags($slot) !!}\n@isset($subcopy)\n\n{!! strip_tags($subcopy) !!}\n@endisset\n\n{!! strip_tags($footer ?? '') !!}\n");
    views.addTemplate("__mail.text.message", "<x-mail::layout>\n    {{-- Header --}}\n    <x-slot:header>\n        <x-mail::header :url=\"config('app.url')\">\n            {{ config('app.name') }}\n        </x-mail::header>\n    </x-slot:header>\n\n    {{-- Body --}}\n    {{ $slot }}\n\n    {{-- Subcopy --}}\n    @isset($subcopy)\n        <x-slot:subcopy>\n            <x-mail::subcopy>\n                {{ $subcopy }}\n            </x-mail::subcopy>\n        </x-slot:subcopy>\n    @endisset\n\n    {{-- Footer --}}\n    <x-slot:footer>\n        <x-mail::footer>\n            © {{ date('Y') }} {{ config('app.name') }}. @lang('All rights reserved.')\n        </x-mail::footer>\n    </x-slot:footer>\n</x-mail::layout>\n");
    views.addTemplate("__mail.text.panel", "{{ $slot }}\n");
    views.addTemplate("__mail.text.subcopy", "{{ $slot }}\n");
    views.addTemplate("__mail.text.table", "{{ $slot }}\n");
    views.addTemplate("__mail.html.themes.default", "/* Base */\n\nbody,\nbody *:not(html):not(style):not(br):not(tr):not(code) {\n    box-sizing: border-box;\n    font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif,\n        'Apple Color Emoji', 'Segoe UI Emoji', 'Segoe UI Symbol';\n    position: relative;\n}\n\nbody {\n    -webkit-text-size-adjust: none;\n    background-color: #ffffff;\n    color: #52525b;\n    height: 100%;\n    line-height: 1.4;\n    margin: 0;\n    padding: 0;\n    width: 100% !important;\n}\n\np,\nul,\nol,\nblockquote {\n    line-height: 1.4;\n    text-align: start;\n}\n\na {\n    color: #18181b;\n}\n\na img {\n    border: none;\n}\n\n/* Typography */\n\nh1 {\n    color: #18181b;\n    font-size: 18px;\n    font-weight: bold;\n    margin-top: 0;\n    text-align: start;\n}\n\nh2 {\n    font-size: 16px;\n    font-weight: bold;\n    margin-top: 0;\n    text-align: start;\n}\n\nh3 {\n    font-size: 14px;\n    font-weight: bold;\n    margin-top: 0;\n    text-align: left;\n}\n\np {\n    font-size: 16px;\n    line-height: 1.5em;\n    margin-top: 0;\n    text-align: left;\n}\n\np.sub {\n    font-size: 12px;\n}\n\nimg {\n    max-width: 100%;\n}\n\n/* Layout */\n\n.wrapper {\n    -premailer-cellpadding: 0;\n    -premailer-cellspacing: 0;\n    -premailer-width: 100%;\n    background-color: #fafafa;\n    margin: 0;\n    padding: 0;\n    width: 100%;\n}\n\n.content {\n    -premailer-cellpadding: 0;\n    -premailer-cellspacing: 0;\n    -premailer-width: 100%;\n    margin: 0;\n    padding: 0;\n    width: 100%;\n}\n\n/* Header */\n\n.header {\n    padding: 25px 0;\n    text-align: center;\n}\n\n.header a {\n    color: #18181b;\n    font-size: 19px;\n    font-weight: bold;\n    text-decoration: none;\n}\n\n/* Logo */\n\n.logo {\n    height: 75px;\n    margin-top: 15px;\n    margin-bottom: 10px;\n    max-height: 75px;\n    width: 75px;\n}\n\n/* Body */\n\n.body {\n    -premailer-cellpadding: 0;\n    -premailer-cellspacing: 0;\n    -premailer-width: 100%;\n    background-color: #fafafa;\n    border-bottom: 1px solid #fafafa;\n    border-top: 1px solid #fafafa;\n    margin: 0;\n    padding: 0;\n    width: 100%;\n}\n\n.inner-body {\n    -premailer-cellpadding: 0;\n    -premailer-cellspacing: 0;\n    -premailer-width: 570px;\n    background-color: #ffffff;\n    border-color: #e4e4e7;\n    border-radius: 4px;\n    border-width: 1px;\n    box-shadow: 0 1px 3px 0 rgba(0, 0, 0, 0.1), 0 1px 2px -1px rgba(0, 0, 0, 0.1);\n    margin: 0 auto;\n    padding: 0;\n    width: 570px;\n}\n\n.inner-body a {\n    word-break: break-all;\n}\n\n/* Subcopy */\n\n.subcopy {\n    border-top: 1px solid #e4e4e7;\n    margin-top: 25px;\n    padding-top: 25px;\n}\n\n.subcopy p {\n    font-size: 14px;\n}\n\n/* Footer */\n\n.footer {\n    -premailer-cellpadding: 0;\n    -premailer-cellspacing: 0;\n    -premailer-width: 570px;\n    margin: 0 auto;\n    padding: 0;\n    text-align: center;\n    width: 570px;\n}\n\n.footer p {\n    color: #a1a1aa;\n    font-size: 12px;\n    text-align: center;\n}\n\n.footer a {\n    color: #a1a1aa;\n    text-decoration: underline;\n}\n\n/* Tables */\n\n.table table {\n    -premailer-cellpadding: 0;\n    -premailer-cellspacing: 0;\n    -premailer-width: 100%;\n    margin: 30px auto;\n    width: 100%;\n}\n\n.table th {\n    border-bottom: 1px solid #e4e4e7;\n    margin: 0;\n    padding-bottom: 8px;\n}\n\n.table td {\n    color: #52525b;\n    font-size: 15px;\n    line-height: 18px;\n    margin: 0;\n    padding: 10px 0;\n}\n\n.content-cell {\n    max-width: 100vw;\n    padding: 32px;\n}\n\n/* Buttons */\n\n.action {\n    -premailer-cellpadding: 0;\n    -premailer-cellspacing: 0;\n    -premailer-width: 100%;\n    margin: 30px auto;\n    padding: 0;\n    text-align: center;\n    width: 100%;\n    float: unset;\n}\n\n.button {\n    -webkit-text-size-adjust: none;\n    border-radius: 4px;\n    color: #fff;\n    display: inline-block;\n    overflow: hidden;\n    text-decoration: none;\n}\n\n.button-blue,\n.button-primary {\n    background-color: #18181b;\n    border-bottom: 8px solid #18181b;\n    border-left: 18px solid #18181b;\n    border-right: 18px solid #18181b;\n    border-top: 8px solid #18181b;\n}\n\n.button-green,\n.button-success {\n    background-color: #16a34a;\n    border-bottom: 8px solid #16a34a;\n    border-left: 18px solid #16a34a;\n    border-right: 18px solid #16a34a;\n    border-top: 8px solid #16a34a;\n}\n\n.button-red,\n.button-error {\n    background-color: #dc2626;\n    border-bottom: 8px solid #dc2626;\n    border-left: 18px solid #dc2626;\n    border-right: 18px solid #dc2626;\n    border-top: 8px solid #dc2626;\n}\n\n/* Panels */\n\n.panel {\n    border-left: #18181b solid 4px;\n    margin: 21px 0;\n}\n\n.panel-content {\n    background-color: #fafafa;\n    color: #52525b;\n    padding: 16px;\n}\n\n.panel-content p {\n    color: #52525b;\n}\n\n.panel-item {\n    padding: 0;\n}\n\n.panel-item p:last-of-type {\n    margin-bottom: 0;\n    padding-bottom: 0;\n}\n\n/* Utilities */\n\n.break-all {\n    word-break: break-all;\n}\n");
    # Illuminate/Notifications/resources/views/email.blade.php.
    views.addTemplate("__notifications.email", "<x-mail::message>\n{{-- Greeting --}}\n@if (! empty($greeting))\n# {{ $greeting }}\n@else\n@if ($level === 'error')\n# @lang('Whoops!')\n@else\n# @lang('Hello!')\n@endif\n@endif\n\n{{-- Intro Lines --}}\n@foreach ($introLines as $line)\n{{ $line }}\n\n@endforeach\n\n{{-- Action Button --}}\n@isset($actionText)\n<?php\n    $color = match ($level) {\n        'success', 'error' => $level,\n        default => 'primary',\n    };\n?>\n<x-mail::button :url=\"$actionUrl\" :color=\"$color\">\n{{ $actionText }}\n</x-mail::button>\n@endisset\n\n{{-- Outro Lines --}}\n@foreach ($outroLines as $line)\n{{ $line }}\n\n@endforeach\n\n{{-- Salutation --}}\n@if (! empty($salutation))\n{{ $salutation }}\n@else\n@lang('Regards,')<br>\n{{ config('app.name') }}\n@endif\n\n{{-- Subcopy --}}\n@isset($actionText)\n<x-slot:subcopy>\n@lang(\n    \"If you're having trouble clicking the \\\":actionText\\\" button, copy and paste the URL below\\n\".\n    'into your web browser:',\n    [\n        'actionText' => $actionText,\n    ]\n) <span class=\"break-all\">[{{ $displayableActionUrl }}]({{ $actionUrl }})</span>\n</x-slot:subcopy>\n@endisset\n</x-mail::message>\n");
}

frame mailAppendUtf8(out: *StringBuilder, code: int) {
    if (code < 128) {
        out.appendChar(cast<char>(code));
    } else if (code < 2048) {
        out.appendChar(cast<char>(192 | (code >> 6)));
        out.appendChar(cast<char>(128 | (code & 63)));
    } else if (code < 65536) {
        out.appendChar(cast<char>(224 | (code >> 12)));
        out.appendChar(cast<char>(128 | ((code >> 6) & 63)));
        out.appendChar(cast<char>(128 | (code & 63)));
    } else {
        out.appendChar(cast<char>(240 | (code >> 18)));
        out.appendChar(cast<char>(128 | ((code >> 12) & 63)));
        out.appendChar(cast<char>(128 | ((code >> 6) & 63)));
        out.appendChar(cast<char>(128 | (code & 63)));
    }
}

# html_entity_decode($text, ENT_QUOTES, 'UTF-8') for the entities Blade
# and Markdown write, a few common named ones, and numeric references.
frame mailDecodeEntities(out: *StringBuilder, text: string) {
    local names: string[10] = ["amp", "lt", "gt", "quot", "apos", "nbsp", "copy", "reg", "hellip", "mdash"];
    local codes: int[10] = [38, 60, 62, 34, 39, 160, 169, 174, 8230, 8212];
    local i: int = 0;
    loop (text[i] != 0) {
        if (text[i] != '&') {
            out.appendChar(text[i]);
            i = i + 1;
            continue;
        }
        local end: int = i + 1;
        loop ((end < (i + 12)) && (text[end] != 0) && (text[end] != ';') && (text[end] != '&')) {
            end = end + 1;
        }
        if (text[end] != ';') {
            out.appendChar('&');
            i = i + 1;
            continue;
        }
        local code: int = -1;
        if (text[i + 1] == '#') {
            local k: int = i + 2;
            local hex: bool = (text[k] == 'x') || (text[k] == 'X');
            if (hex) {
                k = k + 1;
            }
            local value: int = 0;
            local valid: bool = k < end;
            loop (valid && (k < end)) {
                local ch: char = text[k];
                local digit: int = -1;
                if ((ch >= '0') && (ch <= '9')) {
                    digit = cast<int>(ch - '0');
                } else if (hex && (ch >= 'a') && (ch <= 'f')) {
                    digit = cast<int>(ch - 'a') + 10;
                } else if (hex && (ch >= 'A') && (ch <= 'F')) {
                    digit = cast<int>(ch - 'A') + 10;
                }
                if ((digit < 0) || (value > 1114111)) {
                    valid = false;
                } else if (hex) {
                    value = (value * 16) + digit;
                } else {
                    value = (value * 10) + digit;
                }
                k = k + 1;
            }
            if (valid && (value > 0) && (value <= 1114111)) {
                code = value;
            }
        } else {
            loop (local n: int = 0; n < 10; n = n + 1) {
                local length: int = cast<int>(strlen(names[n]));
                if (((end - (i + 1)) == length) && (strncmp(&text[i + 1], names[n], cast<long>(length)) == 0)) {
                    code = codes[n];
                    break;
                }
            }
        }
        if (code >= 0) {
            mailAppendUtf8(out, code);
            i = end + 1;
        } else {
            out.appendChar('&');
            i = i + 1;
        }
    }
}

# SimpleMessage::toArray(), the data notifications::email reads.
struct NotificationMailData {
    level: string,
    subject: string,
    greeting: string,
    salutation: string,
    introLines: Array<String>,
    outroLines: Array<String>,
    actionText: string,
    actionUrl: string,
    displayableActionUrl: string,
}

# str_replace(['mailto:', 'tel:'], '', $url).
frame displayableUrl(url: string) ret String {
    local out: StringBuilder = StringBuilder.new(64);
    local owner: *StringBuilder = &out;
    defer owner.destroy();
    if (url != nullptr) {
        local i: int = 0;
        loop (url[i] != 0) {
            if (strncmp(&url[i], "mailto:", 7) == 0) {
                i = i + 7;
            } else if (strncmp(&url[i], "tel:", 4) == 0) {
                i = i + 4;
            } else {
                out.appendChar(url[i]);
                i = i + 1;
            }
        }
    }
    return String.new(out.toString());
}

struct MailMarkdown {
    views: *Views,
    themeName: String,

    # Registers the mail components and theme on `views` (borrowed) and
    # the mail:: namespace, with the default theme.
    frame new(views: *Views) ret MailMarkdown {
        mailMarkdownTemplates(views);
        views.replaceNamespace("mail", "vendor.mail.html,__mail.html");
        views.replaceNamespace("notifications", "vendor.notifications,__notifications");
        return MailMarkdown { views: views, themeName: String.new("default") };
    }

    # Markdown::theme($theme): the view mail.<theme> when one exists, a
    # namespaced view name as given, else mail::themes.<theme>.
    frame theme(this: *MailMarkdown, name: string) ret *MailMarkdown {
        this.themeName.destroy();
        this.themeName = String.new(name);
        return this;
    }

    frame getTheme(this: *MailMarkdown) ret string {
        return this.themeName.data;
    }

    # Markdown::parse($text): CommonMark with tables and raw HTML, as an
    # owned String.
    frame parse(text: string) ret String {
        local options: MarkdownOptions = MarkdownOptions.defaults();
        options.allow_html = true;
        options.strikethrough = false;
        return Markdown.render(text, &options);
    }

    # The theme stylesheet's view name.
    frame themeView(this: *MailMarkdown) ret String {
        local name: string = this.themeName.data;
        local namespaced: bool = false;
        loop (local i: int = 0; name[i] != 0; i = i + 1) {
            if ((name[i] == ':') && (name[i + 1] == ':')) {
                namespaced = true;
            }
        }
        if (namespaced) {
            return String.new(name);
        }
        local custom: StringBuilder = StringBuilder.new(32);
        local customOwner: *StringBuilder = &custom;
        defer customOwner.destroy();
        if (strncmp(name, "mail.", 5) != 0) {
            custom.append("mail.");
        }
        custom.append(name);
        if (this.views.find(custom.toString()) != nullptr) {
            return String.new(custom.toString());
        }
        local fallback: StringBuilder = StringBuilder.new(32);
        local fallbackOwner: *StringBuilder = &fallback;
        defer fallbackOwner.destroy();
        fallback.append("mail::themes.");
        fallback.append(name);
        return String.new(fallback.toString());
    }

    # Markdown::render($view, $data): the HTML part, with the theme's CSS
    # inlined. Returns an owned String.
    frame render<T>(this: *MailMarkdown, view: string, data: *T) ret String {
        this.views.replaceNamespace("mail", "vendor.mail.html,__mail.html");
        local contents: String = this.views.render<T>(view, data);
        local contentsOwner: *String = &contents;
        defer contentsOwner.destroy();
        # str_replace('\[', '[', $contents): Markdown escapes of brackets.
        local unescaped: StringBuilder = StringBuilder.new(cast<int>(contents.length) + 1);
        local unescapedOwner: *StringBuilder = &unescaped;
        defer unescapedOwner.destroy();
        loop (local i: int = 0; contents.data[i] != 0; i = i + 1) {
            if ((contents.data[i] == '\\') && (contents.data[i + 1] == '[')) {
                continue;
            }
            unescaped.appendChar(contents.data[i]);
        }
        local themeName: String = this.themeView();
        local themeOwner: *String = &themeName;
        defer themeOwner.destroy();
        local css: String = this.views.render<T>(themeName.data, data);
        local cssOwner: *String = &css;
        defer cssOwner.destroy();
        return CssInliner.inline(unescaped.toString(), css.data);
    }

    # Markdown::renderText($view, $data): the text part. Runs of line
    # breaks become one blank line and entities are decoded. Returns an
    # owned String.
    frame renderText<T>(this: *MailMarkdown, view: string, data: *T) ret String {
        this.views.replaceNamespace("mail", "vendor.mail.text,__mail.text");
        local contents: String = String.new(nullptr);
        try {
            contents = this.views.render<T>(view, data);
        } catch (message: string) {
            this.views.replaceNamespace("mail", "vendor.mail.html,__mail.html");
            throw message;
        }
        this.views.replaceNamespace("mail", "vendor.mail.html,__mail.html");
        local contentsOwner: *String = &contents;
        defer contentsOwner.destroy();
        local collapsed: StringBuilder = StringBuilder.new(cast<int>(contents.length) + 1);
        local collapsedOwner: *StringBuilder = &collapsed;
        defer collapsedOwner.destroy();
        local text: string = contents.data;
        local i: int = 0;
        loop (text[i] != 0) {
            if ((text[i] == '\r') || (text[i] == '\n')) {
                local run: int = i;
                loop ((text[run] == '\r') || (text[run] == '\n')) {
                    run = run + 1;
                }
                if ((run - i) >= 2) {
                    collapsed.append("\n\n");
                } else {
                    collapsed.appendChar(text[i]);
                }
                i = run;
                continue;
            }
            collapsed.appendChar(text[i]);
            i = i + 1;
        }
        local decoded: StringBuilder = StringBuilder.new(collapsed.len() + 1);
        local decodedOwner: *StringBuilder = &decoded;
        defer decodedOwner.destroy();
        mailDecodeEntities(&decoded, collapsed.toString());
        return String.new(decoded.toString());
    }

    # A Mailable's content(markdown: ...): sets the message's HTML and text
    # bodies from the view.
    frame build<T>(this: *MailMarkdown, message: *MailMessage, view: string, data: *T) {
        local html: String = this.render<T>(view, data);
        local htmlOwner: *String = &html;
        defer htmlOwner.destroy();
        local text: String = this.renderText<T>(view, data);
        local textOwner: *String = &text;
        defer textOwner.destroy();
        message.html(html.data).text(text.data);
    }

    # Renders `notifier`'s simple mail messages with notifications::email
    # (or the notification's markdown view) and this theme, as Laravel's
    # MailChannel does. Both stay borrowed: keep this alive while the
    # notifier sends.
    frame forNotifications(this: *MailMarkdown, notifier: *Notifier) {
        notifier.renderMailWith(this.renderNotification);
    }

    # Sets `message`'s HTML and text bodies from `notification`.
    frame renderNotification(this: *MailMarkdown, notification: *Notification, message: *MailMessage) {
        local displayable: String = displayableUrl(notification.actionUrl.data);
        local displayableOwner: *String = &displayable;
        defer displayableOwner.destroy();
        local greeting: string = notification.greet.data;
        local data: NotificationMailData = NotificationMailData { level: notification.level.data, subject: message.getSubject(), greeting: greeting, salutation: notification.salute.data, introLines: notification.introLines, outroLines: notification.outroLines, actionText: notification.actionText.data, actionUrl: notification.actionUrl.data, displayableActionUrl: displayable.data };
        local view: string = notification.markdownView();
        if (view == nullptr) {
            view = "notifications::email";
        }
        # MailChannel::markdownRenderer: the message's theme, if any.
        local theme: string = notification.themeName();
        if (theme == nullptr) {
            this.build<NotificationMailData>(message, view, &data);
            return;
        }
        local saved: String = this.themeName;
        this.themeName = String.new(theme);
        try {
            this.build<NotificationMailData>(message, view, &data);
        } catch (failure: string) {
            this.themeName.destroy();
            this.themeName = saved;
            throw failure;
        }
        this.themeName.destroy();
        this.themeName = saved;
    }

    frame destroy(this: *MailMarkdown) {
        this.themeName.destroy();
    }
}
