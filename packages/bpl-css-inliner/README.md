# bpl-css-inliner

CSS inlining for HTML email, following tijsverkoyen/CssToInlineStyles
(which Laravel's Markdown mail uses). The rules in a page's `<style>` tags,
plus an optional extra stylesheet, are written into each matching element's
`style` attribute. Many mail clients ignore `<style>`, so this keeps the
styling. The package has no native dependencies.

```bpl
import [CssInliner] from "bpl-css-inliner";
import [String] from "std/string.bpl";
import printf from "std/c.bpl";

frame main() ret int {
    local html: String = CssInliner.inline("<p class=\"lead\">Hello</p>", "p { margin: 0 } .lead { font-size: 18px }");
    printf("%s\n", html.data);
    html.destroy();
    return 0;
}
```

The example prints
`<p class="lead" style="margin: 0; font-size: 18px;">Hello</p>`.

`CssInliner.inline(html, css)` returns a new `String`; `css` may be null.

- **Cleanup.** The CSS is cleaned up as the PHP library does. Comments,
  `@charset` and `@media` blocks are removed, `"` becomes `'`, and
  whitespace collapses.
- **Order.** Rules apply in specificity order, then source order.
  Specificity follows the library's patterns: ids; classes, attributes and
  the supported pseudo-classes; element names.
- **Conflicts.** A later property replaces an earlier one unless only the
  earlier one is `!important`, and a replaced property moves to the end.
  The element's own style declarations are kept and come last.
- **Selectors.** Supported: type, `*`, classes, ids, `[attr]` and
  `[attr=value]`, `:not()` of one simple selector, `:first-child`,
  `:last-child`, `:only-child`, `:first-of-type`, `:last-of-type`, and the
  descendant and child combinators. Rules with other selectors (such as
  pseudo-elements) are skipped, as Symfony's CssSelector rejects them.
- **Markup.** It is kept exactly as written: only `style` attributes change,
  with `&` and `"` escaped. The PHP library re-serializes the whole
  document through DOMDocument instead. `<style>` elements stay in the page.
