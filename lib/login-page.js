// The page the browser lands on after `af-cli login`. It is served by the CLI
// itself, so it has no external files and works offline. Only fixed text goes
// in it: nothing from the request is ever echoed back.
const PAGES = {
  complete: {
    title: 'You’re signed in',
    detail: 'The API Frenzy CLI is connected. Close this page and return to your terminal.',
    tone: 'ok',
    icon: '<path d="M20 6 9 17l-5-5"/>',
  },
  cancelled: {
    title: 'Sign-in cancelled',
    detail: 'The CLI was not given access. Run af-cli login to try again.',
    tone: 'bad',
    icon: '<path d="M18 6 6 18M6 6l12 12"/>',
  },
  invalid: {
    title: 'Sign-in failed',
    detail: 'This link does not match the sign-in your terminal started. Run af-cli login to try again.',
    tone: 'bad',
    icon: '<path d="M18 6 6 18M6 6l12 12"/>',
  },
};

function loginPage(result) {
  const { title, detail, tone, icon } = PAGES[result];
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title} | API Frenzy CLI</title>
<style>
:root{color-scheme:light dark;--bg:#f8fafc;--card:#fff;--line:#e2e6ee;--ink:#10131c;--soft:#5b6475;--glow:#0a66e81f;--grid:#0f15240d;--ok:#157a4b;--bad:#c62828}
@media (prefers-color-scheme:dark){:root{--bg:#090c13;--card:#11141d;--line:#262b38;--ink:#f2f4f8;--soft:#a0a8b8;--glow:#4aa3ff33;--grid:#eaf0f50d;--ok:#4ccb8a;--bad:#ff7b72}}
*{box-sizing:border-box}
body{margin:0;min-height:100vh;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:32px;padding:32px 16px;background:radial-gradient(ellipse 46rem 26rem at 50% 24%,var(--glow),transparent 72%) var(--bg);color:var(--ink);font:15px/1.6 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;text-align:center}
body::before{content:"";position:fixed;inset:0;z-index:-1;pointer-events:none;background:linear-gradient(var(--grid) 1px,transparent 1px) 0 0/40px 40px,linear-gradient(90deg,var(--grid) 1px,transparent 1px) 0 0/40px 40px;-webkit-mask-image:radial-gradient(ellipse 70% 60% at 50% 0%,#000 30%,transparent 75%);mask-image:radial-gradient(ellipse 70% 60% at 50% 0%,#000 30%,transparent 75%)}
main{width:100%;max-width:400px;padding:40px 32px;border:1px solid var(--line);border-radius:16px;background:var(--card);box-shadow:0 16px 40px -16px #0003}
.icon{display:inline-flex;align-items:center;justify-content:center;width:56px;height:56px;border:1px solid;border-radius:16px}
.ok{color:var(--ok)}.bad{color:var(--bad)}
h1{margin:20px 0 8px;font-size:24px;line-height:1.25;letter-spacing:-.02em}
p{margin:0;color:var(--soft)}
footer{display:flex;align-items:center;gap:8px;font-size:13px;font-weight:600}
</style>
</head>
<body>
<main>
<span class="icon ${tone}"><svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${icon}</svg></span>
<h1>${title}</h1>
<p>${detail}</p>
</main>
<footer><svg width="24" height="14" viewBox="40 40 1000 580" aria-hidden="true"><path fill="currentColor" fill-rule="evenodd" d="M42 615 430 45h192L497 615H370l25-125H255l-83 125Zm276-225h101l49-225Z"/><path fill="#1a9be8" d="M680 45h357l-49 105H774l-25 108h196l-65 107H725l-57 250H550Z"/></svg>API Frenzy</footer>
</body>
</html>`;
}

module.exports = { loginPage };
