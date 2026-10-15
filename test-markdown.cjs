// Exercise the real renderer without booting a server or a DOM.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const source = fs.readFileSync('public/app.js', 'utf8');
const helpers = source.slice(source.indexOf('function esc('), source.indexOf('/* ── state'));
const context = vm.createContext({});
vm.runInContext(helpers + '\nthis.render = markdown;', context);
const render = text => context.render(text);

const example = 'Based on my exploration:\n\n### 1. Performance & Technical Optimizations\n* **Three.js Optimization:** The `lift.js` uses a `PMREMGenerator`.\n* **Image Optimization:** Use responsive images.\n\n### 2. User Experience\n* **Contact Flow:** Improve the form.';
const formatted = render(example);
assert.match(formatted, /<h3>1\. Performance &amp; Technical Optimizations<\/h3><ul><li><strong>Three\.js Optimization:<\/strong>/);
assert.match(formatted, /<code>lift\.js<\/code>/);
assert.match(formatted, /<\/ul><h3>2\. User Experience<\/h3><ul>/);
assert.doesNotMatch(formatted, /###|<p>\* /);
assert.equal(render('# Title\nIntro\n\n## Subheading\nMore'), '<h1>Title</h1><p>Intro</p><h2>Subheading</h2><p>More</p>');
assert.equal(render('### Heading ###'), '<h3>Heading</h3>');
assert.equal(render('- One\n- Two\n\nAfter'), '<ul><li>One</li><li>Two</li></ul><p>After</p>');
assert.equal(render('3. Three\n4. Four\n\n* Bullet'), '<ol start="3"><li>Three</li><li>Four</li></ol><ul><li>Bullet</li></ul>');
assert.equal(render('- Parent\n  - Child\n    1. Nested\n  - Sibling\n- Other'), '<ul><li>Parent<ul><li>Child<ol><li>Nested</li></ol></li><li>Sibling</li></ul></li><li>Other</li></ul>');
assert.equal(render('- One\n\n- Two'), '<ul><li>One</li><li>Two</li></ul>');
assert.equal(render('- A long item\n  continued here\n- Next'), '<ul><li>A long item<br>continued here</li><li>Next</li></ul>');
assert.equal(render('One\r\n\r\n### Title\r\n+ Item'), '<p>One</p><h3>Title</h3><ul><li>Item</li></ul>');
assert.match(render('| Name | Value |\n| --- | --- |\n| A | **B** |\n\nEnd'), /<th>Name<\/th>.*<td><strong>B<\/strong><\/td>.*<\/table><\/div><p>End<\/p>/);
assert.equal(render('`### literal` and `* literal`'), '<p><code>### literal</code> and <code>* literal</code></p>');
assert.equal(render('```md\n### literal\n* item\n```'), '<pre class="code"><code>### literal\n* item</code></pre>');
assert.equal(render('```html\n<script>alert(1)</script>'), '<pre class="code"><code>&lt;script&gt;alert(1)&lt;/script&gt;</code></pre>');
for (const text of ['### <img src=x onerror=alert(1)>', '* <script>alert(1)</script>', '| <svg onload=alert(1)> |\n| text |', '`<img src=x onerror=alert(1)>`']) {
  assert.doesNotMatch(render(text), /<(?:script|img|svg)\b/i);
}
// Streaming fragments may be incomplete, but they must stay safe and become
// semantic headings/lists as soon as enough text arrives.
for (let i = 0; i <= example.length; i++) assert.doesNotMatch(render(example.slice(0, i)), /<(?:script|img|svg)\b/i);
assert.doesNotThrow(() => render(Array.from({length:150}, (_, i) => ' '.repeat(i * 2) + '- nested').join('\n')));
console.log('Markdown headings, list indentation, streaming fragments, tables and HTML escaping passed');
